// oxlint-disable effecttsgo/node-builtin-import -- listing needs Dirents from readdir and Promise-based stat/realpath inside async scans
import * as NodeFSP from "node:fs/promises";

import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as RcMap from "effect/RcMap";
import * as Schema from "effect/Schema";

import {
  PROJECT_SEARCH_SCOPE_LOCAL_CHANGES,
  type FilesystemBrowseInput,
  type FilesystemBrowseResult,
  type ProjectEntry,
  type ProjectListEntriesInput,
  type ProjectListEntriesResult,
  type ProjectListIgnoredFilesInput,
  type ProjectListIgnoredFilesResult,
  type ProjectSearchContentsInput,
  type ProjectSearchContentsResult,
  type ProjectSearchEntriesInput,
  type ProjectSearchEntriesResult,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { isExplicitRelativePath, isNetworkPath, isWindowsAbsolutePath } from "@t3tools/shared/path";
import { normalizeSearchQuery, PATH_QUERY_PREFIX_PATTERN } from "@t3tools/shared/searchRanking";

import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import { VcsPluginDrivers } from "../plugins/VcsPluginDrivers.ts";
import { VcsDriverRegistry } from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as LocalChanges from "./LocalChanges.ts";
import * as WorkspacePaths from "./WorkspacePaths.ts";
import * as WorkspaceSearchIndex from "./WorkspaceSearchIndex.ts";

export class WorkspaceEntriesWindowsPathUnsupportedError extends Schema.TaggedError<WorkspaceEntriesWindowsPathUnsupportedError>()(
  "WorkspaceEntriesWindowsPathUnsupportedError",
  {
    cwd: Schema.optional(Schema.String),
    partialPath: Schema.String,
    platform: Schema.String,
  },
) {
  override get message(): string {
    const cwd = this.cwd ? ` from '${this.cwd}'` : "";
    return `Windows-style workspace path '${this.partialPath}' is not supported on '${this.platform}'${cwd}.`;
  }
}

export class WorkspaceEntriesCurrentProjectRequiredError extends Schema.TaggedError<WorkspaceEntriesCurrentProjectRequiredError>()(
  "WorkspaceEntriesCurrentProjectRequiredError",
  {
    partialPath: Schema.String,
  },
) {
  override get message(): string {
    return `A current project is required to browse relative workspace path '${this.partialPath}'.`;
  }
}

export class WorkspaceEntriesReadDirectoryError extends Schema.TaggedError<WorkspaceEntriesReadDirectoryError>()(
  "WorkspaceEntriesReadDirectoryError",
  {
    cwd: Schema.optional(Schema.String),
    partialPath: Schema.String,
    parentPath: Schema.String,
    cause: Schema.Defect(),
  },
) {
  get pathMissing(): boolean {
    return (this.cause as NodeJS.ErrnoException | undefined)?.code === "ENOENT";
  }

  override get message(): string {
    const cwd = this.cwd ? ` from '${this.cwd}'` : "";
    return `Failed to read workspace directory '${this.parentPath}' while browsing '${this.partialPath}'${cwd}.`;
  }
}

/**
 * Atelier fork: text search where the tree is never walked and no plugin lists the changed
 * files: a folder holding a VCS plugin's checkout, or a repository whose plugin is off.
 */
export class WorkspaceEntriesSearchUnavailableError extends Schema.TaggedError<WorkspaceEntriesSearchUnavailableError>()(
  "WorkspaceEntriesSearchUnavailableError",
  { cwd: Schema.String },
) {
  override get message(): string {
    return `Text search is not available in a folder holding a VCS plugin's checkout, or a repository whose plugin is off: ${this.cwd}.`;
  }
}

/** Atelier fork: a VCS plugin's command failed while listing the changed files search covers. */
export class WorkspaceEntriesLocalChangesError extends Schema.TaggedError<WorkspaceEntriesLocalChangesError>()(
  "WorkspaceEntriesLocalChangesError",
  { cwd: Schema.String, detail: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return this.detail.trim() || "A VCS plugin's command failed while listing changed files.";
  }
}

export const WorkspaceEntriesBrowseError = Schema.Union([
  WorkspaceEntriesWindowsPathUnsupportedError,
  WorkspaceEntriesCurrentProjectRequiredError,
  WorkspaceEntriesReadDirectoryError,
]);
export type WorkspaceEntriesBrowseError = typeof WorkspaceEntriesBrowseError.Type;

export const WorkspaceEntriesError = Schema.Union([
  WorkspaceEntriesReadDirectoryError,
  WorkspacePaths.WorkspaceRootNotExistsError,
  WorkspacePaths.WorkspaceRootCreateFailedError,
  WorkspacePaths.WorkspaceRootStatFailedError,
  WorkspacePaths.WorkspaceRootNotDirectoryError,
  WorkspaceSearchIndex.WorkspaceSearchIndexCreateFailed,
  WorkspaceSearchIndex.WorkspaceSearchIndexScanTimedOut,
  WorkspaceSearchIndex.WorkspaceSearchIndexSearchFailed,
  WorkspaceEntriesSearchUnavailableError,
  WorkspaceEntriesLocalChangesError,
]);
export type WorkspaceEntriesError = typeof WorkspaceEntriesError.Type;

export class WorkspaceEntries extends Context.Service<
  WorkspaceEntries,
  {
    readonly browse: (
      input: FilesystemBrowseInput,
    ) => Effect.Effect<FilesystemBrowseResult, WorkspaceEntriesBrowseError>;
    readonly list: (
      input: ProjectListEntriesInput,
    ) => Effect.Effect<ProjectListEntriesResult, WorkspaceEntriesError>;
    readonly search: (
      input: ProjectSearchEntriesInput,
    ) => Effect.Effect<ProjectSearchEntriesResult, WorkspaceEntriesError>;
    readonly listIgnoredFiles: (
      input: ProjectListIgnoredFilesInput,
    ) => Effect.Effect<ProjectListIgnoredFilesResult, WorkspaceEntriesError>;
    readonly searchContents: (
      input: ProjectSearchContentsInput,
    ) => Effect.Effect<ProjectSearchContentsResult, WorkspaceEntriesError>;
    readonly refresh: (cwd: string, mode?: "passive") => Effect.Effect<void>;
    /** Atelier fork: the next search in a VCS plugin's repository lists its changes again. */
    readonly forgetLocalChanges: (cwd: string) => Effect.Effect<void>;
  }
>()("t3/workspace/WorkspaceEntries") {}

/** Ignored files offered for copying; more than this is a build folder, not config. */
const IGNORED_FILES_LIMIT = 200;
// Atelier fork: how long a folder's probe for a VCS plugin's checkout below it holds.
const PLUGIN_CHECKOUT_PROBE_TTL_MS = 60_000;
const PLUGIN_CHECKOUT_MISS_TTL_MS = 5_000;

/** Paths sent to one `git check-ignore` call when labelling a folder's children. */
const IGNORE_CHECK_CHUNK_SIZE = 1000;

/** Children classified at once when listing a folder; each symlink costs a realpath and a stat. */
const SYMLINK_RESOLVE_BATCH_SIZE = 64;

const resolveBrowseTarget = Effect.fn("WorkspaceEntries.resolveBrowseTarget")(function* (
  input: FilesystemBrowseInput,
  path: Path.Path,
): Effect.fn.Return<string, WorkspaceEntriesBrowseError> {
  const platform = yield* HostProcess.Platform;
  if (platform !== "win32" && isWindowsAbsolutePath(input.partialPath)) {
    return yield* new WorkspaceEntriesWindowsPathUnsupportedError({
      cwd: input.cwd,
      partialPath: input.partialPath,
      platform,
    });
  }

  if (!isExplicitRelativePath(input.partialPath)) {
    return path.resolve(expandHomePath(input.partialPath, yield* HostProcess.HomeDirectory));
  }

  if (!input.cwd) {
    return yield* new WorkspaceEntriesCurrentProjectRequiredError({
      partialPath: input.partialPath,
    });
  }
  return path.resolve(
    expandHomePath(input.cwd, yield* HostProcess.HomeDirectory),
    input.partialPath,
  );
});

// A link to an unresponsive network share must not hold up the local entries beside it.
const SYMLINK_TARGET_STAT_TIMEOUT = Duration.seconds(1);
// A timed-out stat cannot be cancelled and keeps a libuv worker (4 by default) busy,
// so cap target stats in flight to leave most of the pool to other fs work.
const MAX_PENDING_SYMLINK_TARGET_STATS = 2;
/**
 * Atelier fork: mount points in `mount` output (macOS, `<device> on <path> (<options>)`) or in
 * `/proc/self/mounts` (Linux, octal-escaped fields).
 */
export function parseMountPoints(output: string, platform: string): ReadonlyArray<string> {
  const lines = output.split("\n").filter((line) => line.length > 0);
  if (platform === "linux")
    return lines.flatMap((line) => {
      const field = line.split(" ")[1];
      return field === undefined
        ? []
        : [
            field.replace(/\\([0-7]{3})/g, (_, octal: string) =>
              String.fromCharCode(parseInt(octal, 8)),
            ),
          ];
    });
  return lines.flatMap((line) => {
    const match = / on (.+) \([^()]*\)$/.exec(line);
    return match === null ? [] : [match[1]!];
  });
}

// macOS firmlinks: `/System/Volumes/Data/Users/…` and `/Users/…` are one folder, and `realpath`
// keeps whichever spelling it was given.
const DARWIN_DATA_VOLUME = "/System/Volumes/Data";
const withoutDataVolume = (target: string) =>
  target === DARWIN_DATA_VOLUME
    ? "/"
    : target.startsWith(`${DARWIN_DATA_VOLUME}/`)
      ? target.slice(DARWIN_DATA_VOLUME.length)
      : target;

/** Atelier fork: whether a mount point lies strictly inside `root`. */
export function hasMountBelow(
  root: string,
  points: ReadonlyArray<string>,
  path: Path.Path,
  platform: string,
): boolean {
  const below = (from: string, to: string) => {
    const relative = path.relative(from, to);
    return (
      relative !== "" &&
      relative !== ".." &&
      !relative.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relative)
    );
  };
  // As spelled, and on macOS with the Data volume's prefix taken off both.
  return points.some(
    (point) =>
      below(root, point) ||
      (platform === "darwin" && below(withoutDataVolume(root), withoutDataVolume(point))),
  );
}

/** @public */
export const make = Effect.gen(function* () {
  const path = yield* Path.Path;
  const workspacePaths = yield* WorkspacePaths.WorkspacePaths;
  const workspaceSearchIndexes = yield* WorkspaceSearchIndex.WorkspaceSearchIndexMap;
  let pendingSymlinkTargetStats = 0;
  const statSymlinkTarget = (candidate: { readonly name: string; readonly fullPath: string }) => {
    if (pendingSymlinkTargetStats >= MAX_PENDING_SYMLINK_TARGET_STATS) {
      return Promise.resolve(null);
    }
    pendingSymlinkTargetStats++;
    return NodeFSP.stat(candidate.fullPath)
      .then(
        (stats) => (stats.isDirectory() ? candidate : null),
        () => null,
      )
      .finally(() => {
        pendingSymlinkTargetStats--;
      });
  };
  const vcsProcess = yield* VcsProcess.VcsProcess;

  // Atelier fork: a folder inside a VCS plugin's repository, installed plugins off included,
  // gets no tree walk or index. The nearest checkout root decides; in the same folder a plugin's
  // marker wins over `.git`, as the driver registry decides.
  const constructedPlugins = yield* Effect.serviceOption(VcsPluginDrivers);
  const inPluginRepository = Effect.fnUntraced(function* (cwd: string) {
    const current = Option.isSome(constructedPlugins)
      ? constructedPlugins
      : yield* Effect.serviceOption(VcsPluginDrivers);
    const markers = Option.isSome(current) ? current.value.installedMarkers() : [];
    if (markers.length === 0) return false;
    const exists = (target: string) =>
      Effect.promise(() =>
        NodeFSP.access(target).then(
          () => true,
          () => false,
        ),
      );
    // Physical ancestors, as the driver finds the repository: a link can point into one.
    const start = yield* Effect.promise(() => NodeFSP.realpath(cwd).catch(() => path.resolve(cwd)));
    for (let folder = start; ; folder = path.dirname(folder)) {
      for (const marker of markers) {
        if (yield* exists(path.join(folder, marker))) return true;
      }
      if (yield* exists(path.join(folder, ".git"))) return false;
      if (path.dirname(folder) === folder) return false;
    }
  });

  // A folder that holds a plugin's checkout a level or two down, such as a home folder or a
  // wrapper of repositories, walks into it as well. Probed as the folder scan does, outside Git,
  // and remembered for a while: it reads the folder's children and theirs.
  const holdsPluginCheckout = new Map<string, { readonly at: number; readonly holds: boolean }>();
  // A checkout can be another file system, such as a FUSE mount, at any depth: none is walked.
  const platform = yield* HostProcess.Platform;
  // Null when the table cannot be read, which counts as a mount anywhere.
  let mounts: { readonly at: number; readonly points: ReadonlyArray<string> | null } | undefined;
  const mountPoints = Effect.fnUntraced(function* (now: number) {
    if (mounts !== undefined && now - mounts.at < PLUGIN_CHECKOUT_MISS_TTL_MS) return mounts.points;
    const output =
      platform === "linux"
        ? yield* Effect.promise(() =>
            NodeFSP.readFile("/proc/self/mounts", "utf8").catch(() => null),
          )
        : platform === "darwin"
          ? yield* vcsProcess
              .run({
                operation: "WorkspaceEntries.mountPoints",
                command: "/sbin/mount",
                args: [],
                cwd: "/",
                allowNonZeroExit: true,
                timeoutMs: 5_000,
                maxOutputBytes: 1024 * 1024,
              })
              .pipe(
                Effect.map((result) =>
                  result.exitCode === 0 && !result.stdoutTruncated ? result.stdout : null,
                ),
                Effect.orElseSucceed(() => null),
              )
          : "";
    mounts = { at: now, points: output === null ? null : parseMountPoints(output, platform) };
    return mounts.points;
  });
  // Checkouts a folder listing found deeper than the probe reaches, asked again on each probe.
  const foundCheckouts = new Map<string, Set<string>>();
  const containsPluginCheckout = Effect.fnUntraced(function* (cwd: string) {
    const current = Option.isSome(constructedPlugins)
      ? constructedPlugins
      : yield* Effect.serviceOption(VcsPluginDrivers);
    const markers = Option.isSome(current) ? current.value.installedMarkers() : [];
    if (markers.length === 0) return false;
    const now = yield* Clock.currentTimeMillis;
    const known = holdsPluginCheckout.get(cwd);
    // A checkout found stays found a while; none found is asked again soon, as one can appear.
    if (
      known !== undefined &&
      now - known.at < (known.holds ? PLUGIN_CHECKOUT_PROBE_TTL_MS : PLUGIN_CHECKOUT_MISS_TTL_MS)
    )
      return known.holds;
    const root = yield* Effect.promise(() => NodeFSP.realpath(cwd).catch(() => path.resolve(cwd)));
    // In a Git repository, only the mount table is asked: Arc's checkouts are mounts, and Git
    // users keep the search they had, without folder reads on each probe.
    const inGit = yield* Effect.promise(async () => {
      for (let folder = root; ; folder = path.dirname(folder)) {
        if (
          await NodeFSP.access(path.join(folder, ".git")).then(
            () => true,
            () => false,
          )
        )
          return true;
        if (path.dirname(folder) === folder) return false;
      }
    });
    const probed = yield* Effect.promise(async () => {
      if (inGit) return false;
      const marked = async (folder: string) => {
        for (const marker of markers) {
          if (
            await NodeFSP.access(path.join(folder, marker)).then(
              () => true,
              () => false,
            )
          )
            return true;
        }
        return false;
      };
      const childFolders = async (folder: string) =>
        (await NodeFSP.readdir(folder, { withFileTypes: true }).catch(() => []))
          .filter(
            (entry) =>
              entry.isDirectory() && entry.name !== ".git" && entry.name !== "node_modules",
          )
          .map((entry) => path.join(folder, entry.name));
      for (const child of await childFolders(cwd)) {
        if (await marked(child)) return true;
        for (const grandchild of await childFolders(child))
          if (await marked(grandchild)) return true;
      }
      return false;
    });
    const found = yield* Effect.promise(async () => {
      for (const folder of foundCheckouts.get(cwd) ?? []) {
        for (const marker of markers) {
          if (
            await NodeFSP.access(path.join(folder, marker)).then(
              () => true,
              () => false,
            )
          )
            return true;
        }
      }
      return false;
    });
    const points = yield* mountPoints(now);
    const holds = probed || found || points === null || hasMountBelow(root, points, path, platform);
    holdsPluginCheckout.set(cwd, { at: now, holds });
    return holds;
  });
  const holdsMarkedFolder = Effect.fnUntraced(function* (
    cwd: string,
    entries: ReadonlyArray<ProjectEntry>,
  ) {
    const current = Option.isSome(constructedPlugins)
      ? constructedPlugins
      : yield* Effect.serviceOption(VcsPluginDrivers);
    const markers = Option.isSome(current) ? current.value.installedMarkers() : [];
    if (markers.length === 0) return false;
    const marked = yield* Effect.promise(async () => {
      const folders: string[] = [];
      for (const entry of entries) {
        if (entry.kind !== "directory") continue;
        for (const marker of markers) {
          if (
            await NodeFSP.access(path.join(cwd, entry.path, marker)).then(
              () => true,
              () => false,
            )
          ) {
            folders.push(path.join(cwd, entry.path));
            break;
          }
        }
      }
      return folders;
    });
    if (marked.length === 0) return false;
    // The probe asks about these from now on, so search stops indexing the folder too.
    const known = foundCheckouts.get(cwd) ?? new Set<string>();
    for (const folder of marked) known.add(folder);
    foundCheckouts.set(cwd, known);
    holdsPluginCheckout.set(cwd, { at: yield* Clock.currentTimeMillis, holds: true });
    return true;
  });
  const walksPluginRepository = (cwd: string) =>
    inPluginRepository(cwd).pipe(
      Effect.flatMap((inside) => (inside ? Effect.succeed(true) : containsPluginCheckout(cwd))),
    );

  // In a VCS plugin's repository, search covers the files its working copy changed, as the
  // plugin lists them. Keyed by the physical project folder: the working copy and its subfolder.
  const constructedRegistry = yield* Effect.serviceOption(VcsDriverRegistry);
  // One spelling per folder: macOS's `/System/Volumes/Data` prefix goes when it names the same
  // folder on disk, as firmlinked `/Users/…` does.
  const realFolder = (cwd: string) =>
    Effect.promise(async () => {
      const real = await NodeFSP.realpath(cwd).catch(() => path.resolve(cwd));
      const plain = platform === "darwin" ? withoutDataVolume(real) : real;
      if (plain === real) return real;
      const [prefixed, unprefixed] = await Promise.all([
        NodeFSP.stat(real).catch(() => null),
        NodeFSP.stat(plain).catch(() => null),
      ]);
      return prefixed !== null &&
        unprefixed !== null &&
        prefixed.dev === unprefixed.dev &&
        prefixed.ino === unprefixed.ino
        ? plain
        : real;
    });
  const installedMarkers = Effect.fnUntraced(function* () {
    const current = Option.isSome(constructedPlugins)
      ? constructedPlugins
      : yield* Effect.serviceOption(VcsPluginDrivers);
    return Option.isSome(current) ? current.value.installedMarkers() : [];
  });
  // Asked on every search, so a plugin turned off stops search over its cached list at once.
  const localChangesDriver = Effect.fnUntraced(function* (cwd: string) {
    const registry = Option.isSome(constructedRegistry)
      ? constructedRegistry
      : yield* Effect.serviceOption(VcsDriverRegistry);
    const handle = Option.isSome(registry)
      ? yield* registry.value.detect({ cwd }).pipe(Effect.orElseSucceed(() => null))
      : null;
    return handle?.driver.listLocalChanges;
  });
  // The repository root each cached project folder belongs to: a change anywhere in it, such as
  // a branch switch from a sibling project, lists every project in it again.
  const localChangesRoots = new Map<string, string>();
  const loadLocalChanges = Effect.fn("WorkspaceEntries.loadLocalChanges")(function* (cwd: string) {
    const list = yield* localChangesDriver(cwd);
    if (list === undefined) return yield* new WorkspaceEntriesSearchUnavailableError({ cwd });
    const changes = yield* list(cwd).pipe(
      Effect.mapError(
        (cause) => new WorkspaceEntriesLocalChangesError({ cwd, detail: cause.message, cause }),
      ),
    );
    const root = yield* realFolder(changes.root);
    localChangesRoots.set(cwd, root);
    const projectPath = path.relative(root, cwd);
    if (
      projectPath === ".." ||
      projectPath.startsWith(`..${path.sep}`) ||
      path.isAbsolute(projectPath)
    )
      return yield* new WorkspaceEntriesLocalChangesError({
        cwd,
        detail: `${cwd} is not inside the repository at ${changes.root}.`,
      });
    return yield* LocalChanges.readLocalChanges(
      path,
      cwd,
      LocalChanges.pathsInProject(changes.paths, projectPath.split(path.sep).join("/")),
      yield* installedMarkers(),
    );
  });
  const localChanges = yield* LocalChanges.makeLocalChangesCache(loadLocalChanges, (key) =>
    localChangesRoots.delete(key),
  );
  const isSameOrInside = (parent: string, child: string) =>
    child === parent || child.startsWith(parent.endsWith(path.sep) ? parent : parent + path.sep);
  const readLocalChanges = Effect.fnUntraced(function* (cwd: string) {
    const key = yield* realFolder(cwd);
    if ((yield* localChangesDriver(key)) === undefined) {
      yield* localChanges.invalidate((cached) => cached === key);
      return yield* new WorkspaceEntriesSearchUnavailableError({ cwd: key });
    }
    return yield* localChanges.get(key);
  });
  const forgetLocalChanges: WorkspaceEntries["Service"]["forgetLocalChanges"] = (cwd) =>
    realFolder(cwd).pipe(
      Effect.flatMap((changed) =>
        localChanges.invalidate((key) => {
          // A folder whose first listing is still running has no root yet, so it goes too.
          const root = localChangesRoots.get(key);
          return (
            root === undefined ||
            isSameOrInside(root, changed) ||
            isSameOrInside(changed, key) ||
            isSameOrInside(key, changed)
          );
        }),
      ),
    );

  const normalizeWorkspaceRoot = Effect.fn("WorkspaceEntries.normalizeWorkspaceRoot")(function* (
    cwd: string,
  ): Effect.fn.Return<string, WorkspaceEntriesError> {
    return yield* workspacePaths.normalizeWorkspaceRoot(cwd);
  });

  // Refreshing goes through `get`, which restarts the map's idle timer, so idleness is measured
  // from the last search, not the last refresh.
  const lastSearchedAt = new Map<string, number>();
  const indexIdleMillis = Duration.toMillis(WorkspaceSearchIndex.WORKSPACE_INDEX_IDLE_TTL);
  const markSearched = (indexKey: string, now: number) => {
    // A record older than the timeout counts the same as none, so it can go.
    for (const [key, searchedAt] of lastSearchedAt) {
      if (now - searchedAt >= indexIdleMillis) lastSearchedAt.delete(key);
    }
    lastSearchedAt.set(indexKey, now);
  };

  const refresh: WorkspaceEntries["Service"]["refresh"] = Effect.fn("WorkspaceEntries.refresh")(
    function* (cwd, mode) {
      const normalizedCwd = yield* normalizeWorkspaceRoot(cwd).pipe(
        Effect.orElseSucceed(() => cwd),
      );
      yield* forgetLocalChanges(normalizedCwd);
      let pluginRepository: boolean | undefined;
      for (const variant of WorkspaceSearchIndex.WORKSPACE_SEARCH_INDEX_VARIANTS) {
        const indexKey = WorkspaceSearchIndex.workspaceSearchIndexKey(normalizedCwd, variant);
        if (!(yield* RcMap.has(workspaceSearchIndexes.rcMap, indexKey))) {
          continue;
        }
        // An index made before a plugin claimed the folder is dropped, never refreshed.
        pluginRepository ??= yield* walksPluginRepository(normalizedCwd);
        if (pluginRepository) {
          lastSearchedAt.delete(indexKey);
          yield* workspaceSearchIndexes.invalidate(indexKey);
          continue;
        }
        const searchedAt = lastSearchedAt.get(indexKey) ?? 0;
        if ((yield* Clock.currentTimeMillis) - searchedAt >= indexIdleMillis) {
          lastSearchedAt.delete(indexKey);
          yield* workspaceSearchIndexes.invalidate(indexKey);
          continue;
        }
        const recoverRefreshFailure = Effect.fn("WorkspaceEntries.recoverRefreshFailure")(
          function* (
            cause:
              | WorkspaceSearchIndex.WorkspaceSearchIndexCreateFailed
              | WorkspaceSearchIndex.WorkspaceSearchIndexRefreshFailed,
          ) {
            yield* Effect.logWarning("Failed to refresh workspace search index", {
              cwd,
              variant,
              cause,
            });
            yield* workspaceSearchIndexes.invalidate(indexKey);
          },
        );
        yield* Effect.gen(function* () {
          const searchIndex = yield* WorkspaceSearchIndex.WorkspaceSearchIndex;
          yield* searchIndex.refresh(mode);
        }).pipe(
          Effect.provide(workspaceSearchIndexes.get(indexKey)),
          Effect.catchTags({
            WorkspaceSearchIndexCreateFailed: recoverRefreshFailure,
            WorkspaceSearchIndexRefreshFailed: recoverRefreshFailure,
          }),
        );
      }
    },
  );

  const browse: WorkspaceEntries["Service"]["browse"] = Effect.fn("WorkspaceEntries.browse")(
    function* (input) {
      const resolvedInputPath = yield* resolveBrowseTarget(input, path);
      const endsWithSeparator = /[\\/]$/.test(input.partialPath) || input.partialPath === "~";
      const parentPath = endsWithSeparator ? resolvedInputPath : path.dirname(resolvedInputPath);
      const prefix = endsWithSeparator ? "" : path.basename(resolvedInputPath);

      const dirents = yield* Effect.tryPromise({
        try: () => NodeFSP.readdir(parentPath, { withFileTypes: true }),
        catch: (cause) =>
          new WorkspaceEntriesReadDirectoryError({
            cwd: input.cwd,
            partialPath: input.partialPath,
            parentPath,
            cause,
          }),
      }).pipe(
        Effect.catchIf(
          (error) => {
            const code = (error.cause as NodeJS.ErrnoException | undefined)?.code;
            return code === "EACCES" || code === "EPERM";
          },
          () => Effect.succeed([]),
        ),
      );

      const showHidden = endsWithSeparator || prefix.startsWith(".");
      const lowerPrefix = prefix.toLowerCase();
      const entries: Array<{ readonly name: string; readonly fullPath: string }> = [];
      const symlinkCandidates: Array<{ readonly name: string; readonly fullPath: string }> = [];
      for (const dirent of dirents) {
        // Project workspace roots are trimmed on decode, so a trailing-space folder would add a different path.
        if (
          !dirent.name.toLowerCase().startsWith(lowerPrefix) ||
          (!showHidden && dirent.name.startsWith(".")) ||
          dirent.name.trimEnd() !== dirent.name
        ) {
          continue;
        }
        const fullPath = path.join(parentPath, dirent.name);
        if (dirent.isDirectory()) {
          entries.push({ name: dirent.name, fullPath });
        } else if (dirent.isSymbolicLink()) {
          symlinkCandidates.push({ name: dirent.name, fullPath });
        }
      }
      if (symlinkCandidates.length > 0) {
        const resolvedSymlinks = yield* Effect.forEach(
          symlinkCandidates,
          (candidate) =>
            Effect.promise(() => statSymlinkTarget(candidate)).pipe(
              Effect.timeoutOption(SYMLINK_TARGET_STAT_TIMEOUT),
              Effect.map(Option.getOrNull),
            ),
          { concurrency: MAX_PENDING_SYMLINK_TARGET_STATS },
        );
        for (const candidate of resolvedSymlinks) {
          if (candidate !== null) entries.push(candidate);
        }
      }

      return {
        parentPath,
        entries: entries.toSorted((left, right) =>
          left.name.localeCompare(right.name, undefined, { numeric: true }),
        ),
      };
    },
  );

  const search: WorkspaceEntries["Service"]["search"] = Effect.fn("WorkspaceEntries.search")(
    function* (input) {
      const normalizedCwd = yield* normalizeWorkspaceRoot(input.cwd);
      const normalizedQuery = normalizeSearchQuery(input.query, {
        trimLeadingPattern: PATH_QUERY_PREFIX_PATTERN,
      });
      const unavailable = { entries: [], truncated: false, unavailable: true };
      if (yield* inPluginRepository(normalizedCwd))
        return yield* readLocalChanges(normalizedCwd).pipe(
          Effect.map((changes) => ({
            ...LocalChanges.searchLocalEntries(
              changes,
              normalizedQuery,
              input.limit,
              input.kind,
              input.imageOnly,
            ),
            scope: PROJECT_SEARCH_SCOPE_LOCAL_CHANGES,
          })),
          Effect.catchTags({
            WorkspaceEntriesSearchUnavailableError: () => Effect.succeed(unavailable),
          }),
        );
      if (yield* containsPluginCheckout(normalizedCwd)) return unavailable;
      const indexKey = WorkspaceSearchIndex.workspaceSearchIndexKey(normalizedCwd, "paths");
      markSearched(indexKey, yield* Clock.currentTimeMillis);
      const result = yield* Effect.gen(function* () {
        const searchIndex = yield* WorkspaceSearchIndex.WorkspaceSearchIndex;
        return yield* searchIndex.search(normalizedQuery, input.limit, input.kind, input.imageOnly);
      }).pipe(Effect.provide(workspaceSearchIndexes.get(indexKey)));
      if (input.kind === "directory" || input.imageOnly) return result;
      const worktreeFiles = yield* findNestedWorktreeFiles(
        normalizedCwd,
        input.query,
        result.entries,
      );
      if (worktreeFiles.length === 0) return result;
      const entries = [...worktreeFiles, ...result.entries];
      return {
        entries: entries.slice(0, input.limit),
        truncated: result.truncated || entries.length > input.limit,
      };
    },
  );

  // The index skips gitignored folders, where agents often put worktrees (`.worktrees/x`).
  // A path relative to such a worktree is found only when it names an existing file exactly.
  const findNestedWorktreeFiles = Effect.fn("WorkspaceEntries.findNestedWorktreeFiles")(function* (
    cwd: string,
    query: string,
    indexed: ReadonlyArray<ProjectEntry>,
  ) {
    // Like the index query, `./src/a.ts` names `src/a.ts`.
    const relativePath = query
      .trim()
      .replaceAll("\\", "/")
      .replace(/^(?:\.\/)+/, "");
    if (
      !relativePath.includes("/") ||
      relativePath.endsWith("/") ||
      path.isAbsolute(relativePath) ||
      isWindowsAbsolutePath(relativePath) ||
      relativePath.split("/").some((segment) => segment === "..") ||
      indexed.some(
        (entry) =>
          entry.kind === "file" &&
          (entry.path === relativePath || entry.path.endsWith(`/${relativePath}`)),
      )
    ) {
      return [];
    }
    const listWorktrees = (args: ReadonlyArray<string>) =>
      vcsProcess
        .run({
          operation: "WorkspaceEntries.listWorktrees",
          command: "git",
          args: ["worktree", "list", "--porcelain", ...args],
          cwd,
          allowNonZeroExit: true,
          timeoutMs: 5_000,
        })
        .pipe(
          Effect.map((result) => (result.exitCode === 0 ? result.stdout : undefined)),
          Effect.orElseSucceed(() => undefined),
        );
    // Only NUL framing keeps a newline in a worktree path. Pre-2.36 Git rejects `-z`.
    const listed =
      (yield* listWorktrees(["-z"])) ?? (yield* listWorktrees([]))?.replaceAll("\n", "\0");
    if (listed === undefined) return [];
    const realCwd = yield* Effect.promise(() => NodeFSP.realpath(cwd).catch(() => cwd));
    const worktreeRoots = listed.split("\0\0").flatMap((record) => {
      const fields = record.split("\0");
      const worktree = fields.find((field) => field.startsWith("worktree "));
      // A `prunable` record's directory is gone; another checkout may now sit there.
      if (worktree === undefined || fields.some((field) => field.startsWith("prunable"))) return [];
      const root = worktree.slice("worktree ".length);
      const relativeRoot = path.relative(realCwd, root);
      return relativeRoot === "" ||
        relativeRoot === ".." ||
        relativeRoot.startsWith(`..${path.sep}`) ||
        path.isAbsolute(relativeRoot)
        ? []
        : [relativeRoot.split(path.sep).join("/")];
    });
    const matches = yield* Effect.forEach(
      worktreeRoots,
      (relativeRoot) =>
        Effect.promise(async () => {
          const candidate = `${relativeRoot}/${relativePath}`;
          const stat = await NodeFSP.stat(path.join(realCwd, candidate)).catch(() => null);
          return stat?.isFile() ? candidate : null;
        }),
      { concurrency: "unbounded" },
    );
    return matches
      .filter((candidate) => candidate !== null)
      .map((candidate): ProjectEntry => ({ path: candidate, kind: "file" }));
  });

  // Reads only the listed files, each within the size limit.
  const searchLocalContents = Effect.fn("WorkspaceEntries.searchLocalContents")(function* (
    cwd: string,
    input: ProjectSearchContentsInput,
  ) {
    const changes = yield* readLocalChanges(cwd);
    const found = yield* LocalChanges.searchLocalContents(path, cwd, changes, input).pipe(
      Effect.mapError(
        (cause) =>
          new WorkspaceEntriesLocalChangesError({
            cwd,
            detail: "The search took too long. Try a simpler pattern.",
            cause,
          }),
      ),
    );
    return { ...found, scope: PROJECT_SEARCH_SCOPE_LOCAL_CHANGES };
  });

  const searchContents: WorkspaceEntries["Service"]["searchContents"] = Effect.fn(
    "WorkspaceEntries.searchContents",
  )(function* (input) {
    const normalizedCwd = yield* normalizeWorkspaceRoot(input.cwd);
    if (yield* inPluginRepository(normalizedCwd))
      return yield* searchLocalContents(normalizedCwd, input);
    if (yield* containsPluginCheckout(normalizedCwd))
      return yield* new WorkspaceEntriesSearchUnavailableError({ cwd: normalizedCwd });
    const indexKey = WorkspaceSearchIndex.workspaceSearchIndexKey(normalizedCwd, "content");
    markSearched(indexKey, yield* Clock.currentTimeMillis);
    return yield* Effect.gen(function* () {
      const searchIndex = yield* WorkspaceSearchIndex.WorkspaceSearchIndex;
      return yield* searchIndex.searchContents(input);
    }).pipe(Effect.provide(workspaceSearchIndexes.get(indexKey)));
  });

  const list: WorkspaceEntries["Service"]["list"] = Effect.fn("WorkspaceEntries.list")(
    function* (input) {
      const normalizedCwd = yield* normalizeWorkspaceRoot(input.cwd);
      if (input.directoryPath !== undefined) {
        const directoryPath = input.directoryPath;
        const toError = (cause: unknown) =>
          new WorkspaceEntriesReadDirectoryError({
            cwd: normalizedCwd,
            partialPath: directoryPath,
            parentPath: path.resolve(normalizedCwd, directoryPath),
            cause,
          });
        const target =
          directoryPath === ""
            ? { absolutePath: normalizedCwd, relativePath: "" }
            : yield* workspacePaths
                .resolveRelativePathWithinRoot({
                  workspaceRoot: normalizedCwd,
                  relativePath: directoryPath,
                })
                .pipe(Effect.mapError(toError));
        const { entries, throughSymlink, nestedGitRoots } = yield* Effect.tryPromise({
          try: async () => {
            const root = await NodeFSP.realpath(normalizedCwd);
            const isSameOrInside = (parent: string, child: string) => {
              const relativeChild = path.relative(parent, child);
              return (
                relativeChild !== ".." &&
                !relativeChild.startsWith(`..${path.sep}`) &&
                !path.isAbsolute(relativeChild)
              );
            };
            // `filesystem:read` covers the whole OS account, so links may lead out of the
            // root, but not onto a share: Windows signs in to it with the user's credentials.
            const isListable = (resolved: string) =>
              isSameOrInside(root, resolved)
                ? !path.relative(root, resolved).split(path.sep).includes(".git")
                : !isNetworkPath(resolved) && !resolved.split(path.sep).includes(".git");
            const directory = await NodeFSP.realpath(target.absolutePath);
            const relative = path.relative(root, directory);
            if (!isListable(directory) || target.relativePath.split("/").includes(".git")) {
              throw new Error("Directory must not be a network share or inside .git.");
            }
            const children = await NodeFSP.readdir(directory, { withFileTypes: true });
            // Reject canonical ancestors so "Expand all folders" cannot follow a cycle.
            let visitedFolders: Promise<ReadonlyArray<string>> | undefined;
            const loadVisitedFolders = () =>
              (visitedFolders ??= (async () => {
                const folders = [root];
                let current = normalizedCwd;
                for (const segment of target.relativePath.split("/").filter(Boolean)) {
                  current = path.join(current, segment);
                  folders.push(await NodeFSP.realpath(current));
                }
                return folders;
              })());
            const resolveSymlinkKind = async (
              name: string,
            ): Promise<ProjectEntry["kind"] | undefined> => {
              const resolved = await NodeFSP.realpath(path.join(directory, name)).catch(
                () => undefined,
              );
              if (resolved === undefined || !isListable(resolved)) return undefined;
              const stat = await NodeFSP.stat(resolved).catch(() => undefined);
              if (stat?.isFile()) return "file";
              if (!stat?.isDirectory()) return undefined;
              const folders = await loadVisitedFolders();
              return folders.some((folder) => isSameOrInside(resolved, folder))
                ? undefined
                : "directory";
            };
            // Bound filesystem work for directories such as pnpm node_modules.
            const kinds: Array<ProjectEntry["kind"] | undefined> = [];
            for (let offset = 0; offset < children.length; offset += SYMLINK_RESOLVE_BATCH_SIZE) {
              kinds.push(
                // oxlint-disable-next-line effecttsgo/promise-all-in-effect -- already batched; resolveSymlinkKind shares this async function's memoized realpaths
                ...(await Promise.all(
                  children
                    .slice(offset, offset + SYMLINK_RESOLVE_BATCH_SIZE)
                    .map(async (child): Promise<ProjectEntry["kind"] | undefined> => {
                      if (child.name === ".git") return undefined;
                      if (child.isDirectory()) return "directory";
                      if (child.isFile()) return "file";
                      return child.isSymbolicLink() ? resolveSymlinkKind(child.name) : undefined;
                    }),
                )),
              );
            }
            const nestedGitRoots: Array<string> = [];
            const segments = target.relativePath.split("/").filter(Boolean);
            for (let index = 1; index <= segments.length; index += 1) {
              const candidate = segments.slice(0, index).join("/");
              const dotGit = await NodeFSP.lstat(path.join(normalizedCwd, candidate, ".git")).catch(
                () => null,
              );
              if (dotGit) nestedGitRoots.push(candidate);
            }
            return {
              nestedGitRoots,
              entries: children.flatMap((child, index): ProjectEntry[] => {
                const kind = kinds[index];
                if (kind === undefined) return [];
                return [
                  {
                    path: target.relativePath ? `${target.relativePath}/${child.name}` : child.name,
                    kind,
                  },
                ];
              }),
              // Git refuses to classify paths beyond a symbolic link.
              throughSymlink: relative !== target.relativePath.split("/").join(path.sep),
            };
          },
          catch: toError,
        });
        // Atelier fork: a Git repository around a VCS plugin's checkout does not decide what the
        // plugin's files are; only one nested inside the folder does. Its tree is never opened
        // whole, so clients do not offer to.
        // A checkout among this folder's own, at any depth, stops a walk before it goes in.
        const pluginRepository = yield* inPluginRepository(normalizedCwd);
        // Asked even when the probe already says so, so the checkout is remembered after the
        // probe's own finding goes away.
        const marked = yield* holdsMarkedFolder(normalizedCwd, entries);
        const walk = {
          ...(pluginRepository || marked || (yield* containsPluginCheckout(normalizedCwd))
            ? { treeWalkUnavailable: true }
            : {}),
          ...(pluginRepository ? { searchScope: PROJECT_SEARCH_SCOPE_LOCAL_CHANGES } : {}),
        };
        if (nestedGitRoots.length === 0 && pluginRepository)
          return { entries, truncated: false, ...walk };
        let gitRoot = "";
        let gitPrefix = "";
        // stdin avoids argument limits; ignore classification is optional without git/repositories.
        // ./ avoids leading : pathspec magic; check-ignore rejects --literal-pathspecs.
        const checkIgnore = (paths: ReadonlyArray<string>) =>
          vcsProcess
            .run({
              operation: "WorkspaceEntries.list",
              command: "git",
              args: ["-c", "core.fsmonitor=false", "check-ignore", "-z", "--stdin"],
              cwd: path.join(normalizedCwd, gitRoot),
              stdin: `${paths.map((entryPath) => `./${entryPath.slice(gitPrefix.length)}`).join("\0")}\0`,
              allowNonZeroExit: true,
              timeoutMs: 10_000,
              maxOutputBytes: 16 * 1024 * 1024,
            })
            .pipe(Effect.orElseSucceed(() => undefined));
        // Git refuses paths inside a submodule (128) but still answers for nested clones.
        for (const nestedGitRoot of nestedGitRoots) {
          if ((yield* checkIgnore([`${nestedGitRoot}/.git`]))?.exitCode !== 128) continue;
          gitRoot = nestedGitRoot;
          gitPrefix = `${gitRoot}/`;
        }
        const directoryGitPath = target.relativePath.slice(gitPrefix.length);
        // Check ignored folders once to avoid child index lookups; exit 0 guarantees no tracked descendants.
        // Symlinks and glob characters still need per-child checks.
        if (
          entries.length > IGNORE_CHECK_CHUNK_SIZE &&
          directoryGitPath !== "" &&
          !throughSymlink &&
          !/[*?[\\]/.test(directoryGitPath) &&
          (yield* checkIgnore([target.relativePath]))?.exitCode === 0
        ) {
          return {
            entries: entries.map((entry) => ({ ...entry, ignored: true })),
            truncated: false,
            ...walk,
          };
        }
        // check-ignore reads each path as a glob pathspec when it looks for tracked files, so
        // `[id]/page.tsx` counts as tracked when `i/page.tsx` is. status takes literal pathspecs.
        const isGlobPath = (entryPath: string) => /[*?[\\]/.test(entryPath);
        const ignored = new Set<string>();
        const plainPaths = entries.map((entry) => entry.path).filter((p) => !isGlobPath(p));
        for (let offset = 0; offset < plainPaths.length; offset += IGNORE_CHECK_CHUNK_SIZE) {
          const result = yield* checkIgnore(
            plainPaths.slice(offset, offset + IGNORE_CHECK_CHUNK_SIZE),
          );
          if (!result || (result.exitCode !== 0 && result.exitCode !== 1)) break;
          for (const ignoredPath of result.stdout.split("\0")) {
            ignored.add(gitPrefix + ignoredPath.replace(/^\.\//, ""));
          }
        }
        // Pathspecs go in arguments, so batches stay well under Windows' command-line limit.
        const globBatches: Array<Array<string>> = [];
        let batchLength = Infinity;
        for (const entry of entries) {
          if (!isGlobPath(entry.path)) continue;
          const gitPath = entry.path.slice(gitPrefix.length);
          if (batchLength + gitPath.length > 16_000) {
            globBatches.push([]);
            batchLength = 0;
          }
          globBatches.at(-1)?.push(gitPath);
          batchLength += gitPath.length + 1;
        }
        // status prints paths from the repository root, while pathspecs are read from cwd.
        const statusPrefix =
          globBatches.length === 0
            ? undefined
            : yield* vcsProcess
                .run({
                  operation: "WorkspaceEntries.list",
                  command: "git",
                  args: ["rev-parse", "--show-prefix"],
                  cwd: path.join(normalizedCwd, gitRoot),
                  allowNonZeroExit: true,
                  timeoutMs: 10_000,
                })
                .pipe(
                  Effect.map((result) =>
                    result.exitCode === 0 ? result.stdout.replace(/\n$/, "") : undefined,
                  ),
                  Effect.orElseSucceed(() => undefined),
                );
        for (const batch of globBatches) {
          if (statusPrefix === undefined) break;
          // `matching` reports a folder as `name/` only when a rule matches the folder itself.
          const result = yield* vcsProcess
            .run({
              operation: "WorkspaceEntries.list",
              command: "git",
              args: [
                "--no-optional-locks",
                "--literal-pathspecs",
                "-c",
                "core.fsmonitor=false",
                "status",
                "--porcelain=v1",
                "-z",
                "--no-renames",
                "--ignored=matching",
                // status.showUntrackedFiles=no would otherwise reject --ignored.
                "--untracked-files=normal",
                "--",
                ...batch,
              ],
              cwd: path.join(normalizedCwd, gitRoot),
              allowNonZeroExit: true,
              timeoutMs: 10_000,
              maxOutputBytes: 16 * 1024 * 1024,
            })
            .pipe(Effect.orElseSucceed(() => undefined));
          // A cut-off answer cannot say which paths are missing from it, so leave them unlabelled.
          if (!result || result.exitCode !== 0 || result.stdoutTruncated) continue;
          const ignoredPaths = new Set(
            result.stdout
              .split("\0")
              .filter((record) => record.startsWith(`!! ${statusPrefix}`))
              .map((record) => record.slice(3 + statusPrefix.length)),
          );
          const ignoredFolders = [...ignoredPaths].filter((p) => p.endsWith("/"));
          for (const gitPath of batch) {
            if (
              ignoredPaths.has(gitPath) ||
              ignoredFolders.some((folder) => `${gitPath}/`.startsWith(folder))
            ) {
              ignored.add(gitPrefix + gitPath);
            }
          }
        }
        return {
          entries: entries.map((entry) =>
            ignored.has(entry.path) ? { ...entry, ignored: true } : entry,
          ),
          truncated: false,
          ...walk,
        };
      }
      // The whole tree at once; one folder at a time, above, reads only that folder.
      if (yield* walksPluginRepository(normalizedCwd)) return { entries: [], truncated: false };
      const indexKey = WorkspaceSearchIndex.workspaceSearchIndexKey(normalizedCwd, "paths");
      markSearched(indexKey, yield* Clock.currentTimeMillis);
      return yield* Effect.gen(function* () {
        const searchIndex = yield* WorkspaceSearchIndex.WorkspaceSearchIndex;
        return yield* searchIndex.list();
      }).pipe(Effect.provide(workspaceSearchIndexes.get(indexKey)));
    },
  );

  const listIgnoredFiles: WorkspaceEntries["Service"]["listIgnoredFiles"] = Effect.fn(
    "WorkspaceEntries.listIgnoredFiles",
  )(function* (input) {
    const normalizedCwd = yield* normalizeWorkspaceRoot(input.cwd);
    // Atelier fork: a Git repository around a VCS plugin's checkout would list its whole tree.
    if (yield* walksPluginRepository(normalizedCwd)) return { files: [], truncated: false };
    // Filter while streaming so files past any output size stay reachable by search,
    // and keep only the first paths in sort order to bound memory.
    const query = input.query?.toLowerCase() ?? "";
    let paths: Array<string> = [];
    let truncated = false;
    let pending = Buffer.alloc(0);
    const keepSmallest = () => {
      paths = paths.toSorted();
      if (paths.length > IGNORED_FILES_LIMIT) {
        truncated = true;
        paths = paths.slice(0, IGNORED_FILES_LIMIT);
      }
    };
    const onStdoutChunk = (chunk: Uint8Array) => {
      const buffer = pending.length === 0 ? Buffer.from(chunk) : Buffer.concat([pending, chunk]);
      let start = 0;
      for (let end = buffer.indexOf(0); end !== -1; end = buffer.indexOf(0, start)) {
        const entry = buffer.toString("utf8", start, end);
        start = end + 1;
        if (entry.length > 0 && !entry.endsWith("/") && entry.toLowerCase().includes(query)) {
          paths.push(entry);
          if (paths.length > IGNORED_FILES_LIMIT * 4) keepSmallest();
        }
      }
      pending = buffer.subarray(start);
    };
    // `--directory` reports a folder holding nothing but ignored files as one
    // `name/` entry, which is how `node_modules` and build output drop out.
    const result = yield* vcsProcess
      .run({
        operation: "WorkspaceEntries.listIgnoredFiles",
        command: "git",
        args: [
          "-c",
          "core.fsmonitor=false",
          "ls-files",
          "--others",
          "--ignored",
          "--exclude-standard",
          "--directory",
          "--no-empty-directory",
          "-z",
        ],
        cwd: normalizedCwd,
        allowNonZeroExit: true,
        timeoutMs: 10_000,
        maxOutputBytes: 1,
        outputMode: "truncate",
        onStdoutChunk,
      })
      .pipe(Effect.orElseSucceed(() => undefined));
    if (!result || result.exitCode !== 0) return { files: [], truncated: false };
    keepSmallest();
    const files = yield* Effect.forEach(
      paths,
      (relativePath) =>
        Effect.promise(async () => {
          // lstat: following a link could stall on a slow or remote target.
          const stat = await NodeFSP.lstat(path.join(normalizedCwd, relativePath)).catch(
            () => null,
          );
          return stat?.isFile() ? { path: relativePath, byteLength: stat.size } : null;
        }),
      { concurrency: "unbounded" },
    );
    return {
      files: files.filter((file) => file !== null),
      truncated,
    };
  });

  return WorkspaceEntries.of({
    browse,
    forgetLocalChanges,
    list,
    listIgnoredFiles,
    refresh,
    search,
    searchContents,
  });
});

export const layer = Layer.effect(WorkspaceEntries, make).pipe(
  Layer.provide(WorkspaceSearchIndex.WorkspaceSearchIndexMap.layer),
  Layer.provide(VcsProcess.layer),
);

// oxlint-disable-next-line effecttsgo/node-builtin-import -- Random names for staging folders.
import * as NodeCrypto from "node:crypto";

import {
  PLUGIN_MANIFEST_FILE_NAME,
  PluginCheckOutput,
  PluginError,
  SourceControlProviderKind,
  type HostPluginDefinitionData,
  type PluginKind,
  type PluginListResult,
  type PluginManifest,
  type PluginStatus,
  type PluginSummary,
  type VcsDriverKind,
} from "@t3tools/contracts";
import { hostPluginWebUrl } from "@t3tools/source-control-core/shared/hostPlugin";
import {
  hasProjectSettingsOverrides,
  resolveProjectSettings,
} from "@t3tools/shared/projectSettings";
import { isCommandAvailable } from "@t3tools/shared/shell";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PubSub from "effect/PubSub";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import { ProjectionStoreV2 } from "../orchestration-v2/ProjectionStore.ts";
import { ProjectStoreV2 } from "../orchestration-v2/ProjectStore.ts";
import * as ServerSettings from "../serverSettings.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import type * as VcsDriver from "../vcs/VcsDriver.ts";
import { VcsDriverRegistry } from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { resolveWorktreesDirectory } from "../worktreesDirectory.ts";
import { HostPluginDrivers, type HostPluginEntry } from "./HostPluginDrivers.ts";
import {
  makeManifestSourceControlDriver,
  type HostPluginDriverInstance,
} from "./ManifestSourceControlDriver.ts";
import { makeManifestVcsDriver } from "./ManifestVcsDriver.ts";
import { ensurePluginCheckpointTable } from "./pluginCheckpoints.ts";
import { makePluginCommandRunner } from "./pluginCommandRunner.ts";
import { VcsPluginDrivers } from "./VcsPluginDrivers.ts";
import {
  checkPluginFiles,
  checkpointStrategies,
  classifyExecutable,
  manifestCommands,
  readAuthoringHint,
  readIcon,
  readManifest,
  readSvgFile,
  supportsWorktrees,
} from "./pluginManifest.ts";

const STATE_FILE_NAME = ".state.json";
// Atelier fork: each installed plugin's markers from its last valid manifest, so its checkouts
// stay guarded while its copy is unreadable, even across restarts. Cleared on Remove.
const MARKERS_FILE_NAME = ".markers.json";
const IMPORT_MAX_FILES = 2_000;
const IMPORT_MAX_BYTES = 50_000_000;
const CHECK_TIMEOUT_MS = 30_000;
// Detection waits for the startup checks, so a slow one cannot hold every status read.
const STARTUP_CHECK_WAIT = Duration.seconds(45);

export class PluginService extends Context.Service<
  PluginService,
  {
    readonly list: Effect.Effect<PluginListResult>;
    /** `expected` is the kind the importer asked for: the other kind is refused. */
    readonly importFolder: (
      source: string,
      expected?: PluginKind,
    ) => Effect.Effect<PluginListResult, PluginError>;
    readonly remove: (id: string) => Effect.Effect<PluginListResult, PluginError>;
    readonly setEnabled: (
      id: string,
      enabled: boolean,
    ) => Effect.Effect<PluginListResult, PluginError>;
    readonly recheck: (id: string) => Effect.Effect<PluginListResult, PluginError>;
  }
>()("t3/plugins/PluginService") {}

/** The registry source the server's own host plugins are set under. */
const HOST_PLUGIN_SOURCE = "plugins";

interface PluginEntry {
  readonly folder: string;
  readonly directory: string;
  /** What the file says it is, so an invalid one is still listed under its kind. */
  readonly kind: PluginKind;
  readonly manifest: PluginManifest | null;
  /** Its markers, kept from an invalid manifest too: they guard its checkouts either way. */
  readonly markers: ReadonlyArray<string>;
  readonly manifestErrors: ReadonlyArray<string>;
  readonly manifestNotes: ReadonlyArray<string>;
  readonly iconSvg: string | null;
  /** A host plugin's second icon and writing guidance, read from its folder. */
  readonly changeRequestIconSvg: string | null;
  readonly authoringHint: string | null;
  readonly enabled: boolean;
  readonly status: PluginStatus;
  readonly version: string | null;
  /** The account `check` said its tools are signed in as. */
  readonly account: string | null;
  readonly problems: ReadonlyArray<string>;
  readonly lastError: PluginSummary["lastError"];
  readonly checkedAt: string | null;
  readonly driver: VcsDriver.VcsDriver["Service"] | null;
  /** A host plugin's driver, once its check passed. */
  readonly host: HostPluginDriverInstance | null;
}

const vcsManifest = (entry: Pick<PluginEntry, "manifest">) =>
  entry.manifest?.kind === "vcs" ? entry.manifest : null;

/** What clients need of a host plugin: its manifest without commands, icons read in. */
const hostData = (entry: PluginEntry): HostPluginDefinitionData | null => {
  const manifest = entry.manifest;
  if (manifest?.kind !== "host") return null;
  return {
    id: manifest.id,
    label: manifest.label,
    vcs: manifest.vcs,
    remoteMatch: manifest.remotes.match,
    webUrl: manifest.webUrl,
    changeRequestUrl: manifest.changeRequestUrl,
    ...(manifest.changeRequest === undefined ? {} : { changeRequest: manifest.changeRequest }),
    iconSvg: entry.iconSvg,
    changeRequestIconSvg: entry.changeRequestIconSvg,
    ...(manifest.fileUrl === undefined ? {} : { fileUrl: manifest.fileUrl }),
    // Only a checked plugin's driver searches, so clients ask no other.
    ...(entry.host?.index == null ? {} : { search: entry.host.index.targets }),
    ...hostActionsData(manifest, entry.host !== null),
    ...(entry.host !== null && manifest.commands?.findByNumber !== undefined
      ? { readsByNumber: true }
      : {}),
  };
};

/**
 * The actions the manifest's commands turn on, as `ManifestSourceControlDriver` runs them, and
 * whether a watch can follow its change requests: none until the check passed, since only a
 * checked plugin's driver runs them.
 */
const hostActionsData = (
  manifest: Extract<PluginManifest, { kind: "host" }>,
  checked: boolean,
): Pick<HostPluginDefinitionData, "actions" | "merge" | "watch"> => {
  const merges =
    manifest.commands?.mergeChangeRequest !== undefined && manifest.merge !== undefined;
  const actions = !checked
    ? []
    : [
        ...(manifest.commands?.markReady === undefined ? [] : (["ready"] as const)),
        ...(merges ? (["merge"] as const) : []),
      ];
  // `messageFromBody` matters to a host that only creates, too.
  return {
    ...(actions.length === 0 ? {} : { actions }),
    ...(manifest.merge === undefined ? {} : { merge: manifest.merge }),
    ...(checked && manifest.commands?.findByNumber !== undefined
      ? {
          watch: {
            ...(manifest.commands.listChecks === undefined ? {} : { checks: true }),
            ...(manifest.commands.listComments === undefined ? {} : { comments: true }),
            ...(manifest.lookup?.conflicting === true ? { conflicts: true } : {}),
          },
        }
      : {}),
  };
};

const KnownMarkers = Schema.Record(Schema.String, Schema.Array(Schema.String));
const decodeKnownMarkers = Schema.decodeUnknownEffect(Schema.fromJsonString(KnownMarkers));
const encodeKnownMarkers = Schema.encodeEffect(Schema.fromJsonString(KnownMarkers));
const readKnownMarkersFile = (fs: FileSystem.FileSystem, file: string) =>
  fs.readFileString(file).pipe(
    Effect.flatMap(decodeKnownMarkers),
    Effect.orElseSucceed((): Readonly<Record<string, ReadonlyArray<string>>> => ({})),
  );

const PluginState = Schema.Struct({ disabled: Schema.Array(Schema.String) });
const decodeState = Schema.decodeUnknownEffect(Schema.fromJsonString(PluginState));
const encodeState = Schema.encodeEffect(Schema.fromJsonString(PluginState));

const summarize = (entry: PluginEntry): PluginSummary => {
  const vcs = vcsManifest(entry);
  const host = hostData(entry);
  return {
    id: entry.manifest?.id ?? entry.folder,
    kind: entry.kind,
    label: entry.manifest?.label ?? entry.folder,
    enabled: entry.enabled,
    status: entry.status,
    version: entry.version,
    ...(entry.account === null ? {} : { account: entry.account }),
    problems: [...entry.manifestErrors, ...entry.problems],
    ...(entry.manifestNotes.length > 0 ? { notes: entry.manifestNotes } : {}),
    lastError: entry.lastError,
    iconSvg: entry.iconSvg,
    checkpoints: vcs ? [...checkpointStrategies(vcs)] : [],
    supportsWorktrees: vcs ? supportsWorktrees(vcs) : false,
    ...(host === null ? {} : { host }),
    checkedAt: entry.checkedAt,
  };
};

const make = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const settings = yield* ServerSettings.ServerSettingsService;
  const services = yield* Effect.context<
    | VcsProcess.VcsProcess
    | FileSystem.FileSystem
    | Path.Path
    | SqlClient.SqlClient
    | ServerConfig.ServerConfig
  >();
  yield* ensurePluginCheckpointTable().pipe(
    Effect.catch((cause) =>
      Effect.logWarning("Could not create the VCS plugin checkpoint table", { cause }),
    ),
  );

  const directory = path.join(config.baseDir, "plugins");
  const statePath = path.join(directory, STATE_FILE_NAME);
  const entries = new Map<string, PluginEntry>();
  const lock = yield* Semaphore.make(1);
  const startupChecks = yield* Deferred.make<void>();
  // Status caches hold what a driver reported, so they refresh when the drivers change.
  const changes = yield* Effect.acquireRelease(PubSub.unbounded<void>(), PubSub.shutdown);
  // Definitions come from the manifest alone, so a host is known before its check passes.
  const hostEntries = (): ReadonlyArray<HostPluginEntry> =>
    [...entries.values()].flatMap((entry) => {
      const data = entry.enabled ? hostData(entry) : null;
      return data === null
        ? []
        : [
            {
              kind: SourceControlProviderKind.make(data.id),
              data,
              authoringHint: entry.authoringHint,
              commands: Object.keys(entry.manifest?.commands ?? {}),
              instance: entry.host,
              account: entry.account,
            },
          ];
    });
  const syncHostDefinitions = Effect.sync(() =>
    sourceControlDefinitions.setHostPlugins(
      HOST_PLUGIN_SOURCE,
      hostEntries().map((entry) => entry.data),
    ),
  );
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => sourceControlDefinitions.setHostPlugins(HOST_PLUGIN_SOURCE, [])),
  );
  const announce = syncHostDefinitions.pipe(Effect.andThen(PubSub.publish(changes, undefined)));

  const failure = (operation: string, detail: string, pluginId?: string) =>
    new PluginError({ operation, detail, ...(pluginId === undefined ? {} : { pluginId }) });

  const markersPath = path.join(directory, MARKERS_FILE_NAME);
  const readKnownMarkers = readKnownMarkersFile(fs, markersPath);
  const writeKnownMarkers = Effect.fn("PluginService.writeKnownMarkers")(function* (
    known: Readonly<Record<string, ReadonlyArray<string>>>,
  ) {
    const staged = `${markersPath}.${NodeCrypto.randomUUID()}.tmp`;
    yield* fs.writeFileString(staged, yield* encodeKnownMarkers(known));
    yield* fs
      .rename(staged, markersPath)
      .pipe(Effect.tapError(() => fs.remove(staged, { force: true }).pipe(Effect.ignore)));
  }, Effect.ignore);

  const readDisabled = fs.readFileString(statePath).pipe(
    Effect.flatMap(decodeState),
    Effect.map((state) => new Set(state.disabled)),
    Effect.orElseSucceed(() => new Set<string>()),
  );
  // Written beside and renamed over, so an interrupted write never reads as "nothing disabled".
  const writeDisabled = (disabled: ReadonlySet<string>) =>
    fs.makeDirectory(directory, { recursive: true }).pipe(
      Effect.andThen(
        Effect.gen(function* () {
          const staged = `${statePath}.${NodeCrypto.randomUUID()}.tmp`;
          yield* fs.writeFileString(
            staged,
            yield* encodeState({ disabled: [...disabled].toSorted() }).pipe(Effect.orDie),
          );
          yield* fs
            .rename(staged, statePath)
            .pipe(Effect.tapError(() => fs.remove(staged, { force: true }).pipe(Effect.ignore)));
        }),
      ),
      Effect.mapError((cause) =>
        failure("plugins.setEnabled", `Could not save plugin settings: ${cause.message}`),
      ),
    );

  const worktreesDirectory = Effect.gen(function* () {
    const setting = yield* settings.getSettings.pipe(
      Effect.map((value) => value.worktreesDirectory),
      Effect.orElseSucceed(() => ""),
    );
    return resolveWorktreesDirectory(
      setting,
      config.worktreesDir,
      path,
      yield* HostProcess.HomeDirectory,
    );
  });

  // A project's override applies in its folder and in its threads' worktrees.
  const removesAgentCredits = Effect.fn("PluginService.removesAgentCredits")(function* (
    cwd: string,
  ) {
    const current = yield* settings.getSettings.pipe(Effect.orElseSucceed(() => null));
    if (current === null) return false;
    if (!hasProjectSettingsOverrides(current)) return current.removeAgentCreditsOnMerge;
    const projects = Option.getOrUndefined(yield* Effect.serviceOption(ProjectStoreV2));
    const threads = Option.getOrUndefined(yield* Effect.serviceOption(ProjectionStoreV2));
    const own =
      projects === undefined
        ? null
        : yield* projects.findActiveByWorkspaceRoot(cwd).pipe(
            Effect.map((project) => Option.getOrNull(project)?.projectId ?? null),
            Effect.orElseSucceed(() => null),
          );
    const projectId =
      own ??
      (threads === undefined
        ? null
        : yield* threads.getThreadWorktreePaths().pipe(
            Effect.flatMap((paths) => {
              const threadId = paths.find((entry) => entry.worktreePath === cwd)?.threadId;
              return threadId === undefined ? Effect.succeed(null) : threads.findThread(threadId);
            }),
            Effect.map((thread) => thread?.projectId ?? null),
            Effect.orElseSucceed(() => null),
          ));
    return resolveProjectSettings(current, projectId).settings.removeAgentCreditsOnMerge;
  });

  const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));
  const reportError = (folder: string) => (operation: string, message: string) =>
    nowIso.pipe(
      Effect.map((at) => {
        const entry = entries.get(folder);
        if (entry) entries.set(folder, { ...entry, lastError: { operation, message, at } });
      }),
    );

  const load = Effect.fn("PluginService.load")(function* (
    folder: string,
    enabled: boolean,
    pluginDirectory = path.join(directory, folder),
  ) {
    const {
      manifest,
      kind,
      markers: named,
      errors,
      notes,
    } = yield* readManifest(fs, path, pluginDirectory);
    const fileErrors = manifest ? yield* checkPluginFiles(fs, path, pluginDirectory, manifest) : [];
    const idErrors =
      manifest && manifest.id !== folder && pluginDirectory === path.join(directory, folder)
        ? [`id: "${manifest.id}" must match the folder name "${folder}".`]
        : [];
    // A change request's key and a host's settings go by its host name: one name, one host.
    // Checked on every load, so a manifest edited in place cannot take a name in use.
    const webHost = (candidate: PluginManifest | null) =>
      candidate?.kind === "host"
        ? (hostPluginWebUrl(candidate.webUrl)?.url.hostname.toLowerCase() ?? null)
        : null;
    const ownHost = webHost(manifest);
    const sameHost =
      ownHost === null
        ? undefined
        : [...entries].find(
            ([other, entry]) => other !== folder && webHost(entry.manifest) === ownHost,
          );
    const hostErrors =
      sameHost === undefined
        ? []
        : [
            `webUrl: ${ownHost} is already the host of the ${sameHost[1].manifest?.label ?? sameHost[0]} plugin.`,
          ];
    const manifestErrors = [...errors, ...fileErrors, ...idErrors, ...hostErrors];
    const valid = manifestErrors.length === 0 ? manifest : null;
    // An installed copy remembers its markers; a folder being imported is not installed yet.
    const installed = pluginDirectory === path.join(directory, folder);
    const known = installed ? yield* readKnownMarkers : {};
    const remembered = Object.hasOwn(known, folder) ? known[folder]! : [];
    // A valid manifest says which markers are its own. Otherwise what it names, what was
    // remembered, and what this server already guarded (should that file not have been written).
    const markers =
      valid !== null
        ? valid.kind === "vcs"
          ? valid.detect.markers
          : []
        : [
            ...new Set([
              ...named,
              ...remembered,
              ...(installed ? (entries.get(folder)?.markers ?? []) : []),
            ]),
          ];
    if (installed && valid?.kind === "vcs") {
      const current = valid.detect.markers;
      const stored = remembered;
      if (current.length !== stored.length || current.some((marker, i) => marker !== stored[i]))
        yield* writeKnownMarkers({ ...known, [folder]: current });
    }
    return {
      folder,
      directory: pluginDirectory,
      kind,
      manifest: valid,
      markers,
      manifestErrors,
      manifestNotes: notes,
      iconSvg: valid ? yield* readIcon(fs, path, pluginDirectory, valid) : null,
      changeRequestIconSvg:
        valid?.kind === "host"
          ? yield* readSvgFile(fs, path, pluginDirectory, valid.changeRequestIcon)
          : null,
      authoringHint:
        valid?.kind === "host" ? yield* readAuthoringHint(fs, path, pluginDirectory, valid) : null,
      enabled,
      status: valid === null ? "invalid" : enabled ? "checking" : "disabled",
      version: null,
      account: null,
      problems: [],
      lastError: null,
      checkedAt: null,
      driver: null,
      host: null,
    } satisfies PluginEntry as PluginEntry;
  });

  const missingCommands = Effect.fn("PluginService.missingCommands")(function* (
    manifest: PluginManifest,
  ) {
    const names = new Set<string>();
    for (const [, argv] of manifestCommands(manifest)) {
      const executable = classifyExecutable(argv[0]!);
      if (executable.kind === "path") names.add(executable.name);
    }
    const missing: string[] = [];
    for (const name of names) {
      if (!(yield* isCommandAvailable(name))) missing.push(`${name} is not on the server's PATH.`);
    }
    return missing;
  });

  /** Runs `check` and, when it passes, builds the driver. */
  const check = Effect.fn("PluginService.check")(function* (entry: PluginEntry) {
    const checkedAt = yield* nowIso;
    const manifest = entry.manifest;
    if (manifest === null || !entry.enabled) return { ...entry, driver: null, host: null };
    const missing = yield* missingCommands(manifest);
    if (missing.length > 0)
      return {
        ...entry,
        status: "unavailable",
        problems: missing,
        checkedAt,
        driver: null,
        host: null,
      } satisfies PluginEntry;
    const runner = yield* makePluginCommandRunner({
      directory: entry.directory,
      manifest,
      reportError: () => Effect.void,
    });
    const result = yield* runner
      .runJson("check", PluginCheckOutput, {
        cwd: entry.directory,
        timeoutMs: CHECK_TIMEOUT_MS,
      })
      .pipe(Effect.result);
    if (result._tag === "Failure")
      return {
        ...entry,
        status: "unavailable",
        version: null,
        account: null,
        problems: [`check failed: ${result.failure.message}`],
        checkedAt,
        driver: null,
        host: null,
      } satisfies PluginEntry;
    const { version } = result.success;
    const account = result.success.account?.trim() || null;
    const problems = result.success.problems.map(
      (problem) => problem.trim() || "The plugin's check reported a problem without describing it.",
    );
    if (problems.length > 0)
      return {
        ...entry,
        status: "unavailable",
        version,
        account,
        problems,
        checkedAt,
        driver: null,
        host: null,
      } satisfies PluginEntry;
    return yield* withDriver({ ...entry, account }, manifest, version, checkedAt);
  }, Effect.provideContext(services));

  /** An entry whose check passed, with its driver. */
  // One set per plugin id, so a re-check's new driver waits on what the old one started: a
  // native snapshot deletion, or a worktree creation between its check and its command.
  const pluginLocks = new Map<
    string,
    { readonly native: Semaphore.Semaphore; readonly creating: Semaphore.Semaphore }
  >();
  const locksFor = Effect.fnUntraced(function* (id: string) {
    const existing = pluginLocks.get(id);
    if (existing !== undefined) return existing;
    const created = { native: yield* Semaphore.make(1), creating: yield* Semaphore.make(1) };
    pluginLocks.set(id, created);
    return created;
  });

  const withDriver = Effect.fn("PluginService.withDriver")(function* (
    entry: PluginEntry,
    manifest: PluginManifest,
    version: string,
    checkedAt: string,
  ) {
    const checked = {
      ...entry,
      status: "available",
      version,
      problems: [],
      lastError: null,
      checkedAt,
    } as const;
    if (manifest.kind === "host")
      return {
        ...checked,
        driver: null,
        host: yield* makeManifestSourceControlDriver({
          directory: entry.directory,
          manifest,
          data: hostData({ ...entry, manifest })!,
          reportError: reportError(entry.folder),
          removesAgentCredits,
        }),
      } satisfies PluginEntry;
    const driver = yield* makeManifestVcsDriver({
      directory: entry.directory,
      manifest,
      reportError: reportError(entry.folder),
      worktreesDirectory: worktreesDirectory.pipe(Effect.provideService(Path.Path, path)),
      installedMarkers: () => [...entries.values()].flatMap((other) => other.markers),
      locks: yield* locksFor(manifest.id),
    });
    return { ...checked, driver, host: null } satisfies PluginEntry;
  }, Effect.provideContext(services));

  const listFolders = fs.readDirectory(directory).pipe(
    Effect.map((names) => names.filter((name) => !name.startsWith(".")).toSorted()),
    Effect.orElseSucceed((): string[] => []),
  );

  // Host plugins go in a field of their own: a client older than them rejects a row whose kind
  // it does not know, and would lose the whole list.
  const snapshot = (): PluginListResult => {
    const plugins = [...entries.values()].map(summarize);
    const hosts = plugins.filter((plugin) => plugin.kind === "host");
    return {
      plugins: plugins.filter((plugin) => plugin.kind !== "host"),
      ...(hosts.length > 0 ? { hosts } : {}),
      directory,
    };
  };

  // An import interrupted mid-swap leaves the old copy aside: put it back, then drop leftovers.
  for (const name of yield* fs
    .readDirectory(directory)
    .pipe(Effect.orElseSucceed((): string[] => []))) {
    const leftover = path.join(directory, name);
    if (name.startsWith(".previous-")) {
      const aside = yield* readManifest(fs, path, leftover);
      // The name records the folder it came from; an older copy's name has only its manifest.
      const id = /^\.previous-(.+)\.[0-9a-f-]{36}$/.exec(name)?.[1] ?? aside.manifest?.id;
      if (
        id !== undefined &&
        !(yield* fs.exists(path.join(directory, id)).pipe(Effect.orElseSucceed(() => true)))
      ) {
        yield* fs.rename(leftover, path.join(directory, id)).pipe(Effect.ignore);
        continue;
      }
    }
    if (
      name.startsWith(".previous-") ||
      name.startsWith(".import-") ||
      name.startsWith(`${STATE_FILE_NAME}.`)
    )
      yield* fs.remove(leftover, { recursive: true, force: true }).pipe(Effect.ignore);
  }

  // Startup: read every folder now, check in the background.
  const disabledAtStart = yield* readDisabled;
  for (const folder of yield* listFolders) {
    const entry = yield* load(folder, !disabledAtStart.has(folder));
    entries.set(folder, entry);
  }
  yield* syncHostDefinitions;
  yield* Effect.forEach(
    [...entries.values()],
    (entry) =>
      check(entry).pipe(
        // A plugin turned off, removed or replaced meanwhile keeps that newer state.
        Effect.tap((checked) =>
          Effect.sync(() => {
            if (entries.get(entry.folder) === entry) entries.set(entry.folder, checked);
          }),
        ),
        Effect.catchCause((cause) =>
          Effect.logWarning("VCS plugin check failed", { plugin: entry.folder, cause }),
        ),
      ),
    { concurrency: "unbounded", discard: true },
  ).pipe(
    Effect.ensuring(Deferred.succeed(startupChecks, undefined).pipe(Effect.andThen(announce))),
    Effect.forkScoped,
  );

  const findFolder = (id: string, operation: string) => {
    if (!entries.has(id)) return Effect.fail(failure(operation, `No plugin named "${id}".`, id));
    return Effect.succeed(id);
  };

  const walkSource = Effect.fn("PluginService.walkSource")(function* (source: string) {
    let files = 0;
    let bytes = 0;
    const visit: (folder: string) => Effect.Effect<void, PluginError> = Effect.fn(
      "PluginService.visitSource",
    )(function* (folder: string) {
      const names = yield* fs
        .readDirectory(folder)
        .pipe(Effect.mapError(() => failure("plugins.import", `Cannot read ${folder}.`)));
      for (const name of names) {
        const target = path.join(folder, name);
        const link = yield* fs.readLink(target).pipe(Effect.option);
        if (Option.isSome(link))
          return yield* failure(
            "plugins.import",
            `${path.relative(source, target)} is a symbolic link. Copy the file into the plugin folder instead.`,
          );
        const info = yield* fs
          .stat(target)
          .pipe(Effect.mapError(() => failure("plugins.import", `Cannot read ${target}.`)));
        if (info.type === "Directory") {
          yield* visit(target);
          continue;
        }
        files++;
        bytes += Number(info.size);
        if (files > IMPORT_MAX_FILES || bytes > IMPORT_MAX_BYTES)
          return yield* failure(
            "plugins.import",
            "The folder is too large for a plugin. Leave dependencies and build output out of it.",
          );
      }
    });
    yield* visit(source);
  });

  const importFolder: PluginService["Service"]["importFolder"] = Effect.fn(
    "PluginService.importFolder",
  )(function* (requested, expected) {
    const operation = "plugins.import";
    const source = yield* fs
      .realPath(path.resolve(expandHomePath(requested.trim(), yield* HostProcess.HomeDirectory)))
      .pipe(
        Effect.mapError(() => failure(operation, `${requested} does not exist on the server.`)),
      );
    const info = yield* fs.stat(source).pipe(Effect.orElseSucceed(() => null));
    if (info?.type !== "Directory")
      return yield* failure(operation, `${requested} is not a folder.`);
    const realDirectory = yield* fs.realPath(directory).pipe(Effect.orElseSucceed(() => directory));
    if (source === realDirectory || source.startsWith(`${realDirectory}${path.sep}`))
      return yield* failure(operation, "This folder is already in the plugins folder.");
    const preview = yield* readManifest(fs, path, source);
    if (preview.manifest === null) return yield* failure(operation, preview.errors.join(" "));
    const id = preview.manifest.id;
    const kind = preview.manifest.kind;
    if (expected !== undefined && kind !== expected)
      return yield* failure(
        operation,
        kind === "vcs"
          ? "This folder holds a VCS plugin. Import it under Version Control."
          : "This folder holds a host plugin. Import it under Source control providers.",
        id,
      );
    yield* walkSource(source);

    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        // One folder per id: a host plugin must not silently replace a VCS plugin, nor the
        // reverse. Checked under the lock, so no other import installs one meanwhile.
        const installedKind = entries.get(id)?.kind;
        if (installedKind !== undefined && installedKind !== kind)
          return yield* failure(
            operation,
            `A ${installedKind === "vcs" ? "VCS" : "host"} plugin with the id "${id}" is installed. Remove it first, or give this plugin another id.`,
            id,
          );
        yield* fs
          .makeDirectory(directory, { recursive: true })
          .pipe(Effect.mapError((cause) => failure(operation, cause.message, id)));
        const staging = path.join(directory, `.import-${NodeCrypto.randomUUID()}`);
        const cleanupStaging = fs
          .remove(staging, { recursive: true, force: true })
          .pipe(Effect.ignore);
        yield* fs
          .copy(source, staging)
          .pipe(Effect.mapError((cause) => failure(operation, cause.message, id)));
        // The source can change while it is copied; the limits hold for what will be installed.
        yield* walkSource(staging).pipe(Effect.tapError(() => cleanupStaging));
        const disabled = yield* readDisabled;
        // Paths are checked again in the copy, which is what will run.
        const staged = yield* load(id, !disabled.has(id), staging);
        if (staged.manifest === null) {
          yield* cleanupStaging;
          return yield* failure(operation, staged.manifestErrors.join(" "), id);
        }
        // The source can change after the preview; the copy installs under the id it carries.
        if (staged.manifest.id !== id || staged.manifest.kind !== kind) {
          yield* cleanupStaging;
          return yield* failure(operation, "The plugin's id changed while it was imported.", id);
        }
        // Compared as written: fields T3 Code does not read still configure the plugin.
        const manifestText = (folder: string) =>
          fs
            .readFileString(path.join(folder, PLUGIN_MANIFEST_FILE_NAME))
            .pipe(Effect.orElseSucceed(() => null));
        const approved = yield* manifestText(staging);
        const checked = yield* check(staged);
        // The check runs in the copy and can write there, so the limits are checked once more.
        yield* walkSource(staging).pipe(Effect.tapError(() => cleanupStaging));
        const sameManifest = Effect.fnUntraced(function* (folder: string) {
          return approved !== null && (yield* manifestText(folder)) === approved;
        });
        // What installs is what the check approved, not a manifest it rewrote.
        if (!(yield* sameManifest(staging))) {
          yield* cleanupStaging;
          return yield* failure(
            operation,
            "The plugin's manifest changed while it was checked.",
            id,
          );
        }
        // Nor can it remove a file the manifest names, before the installed copy is replaced.
        const afterCheck = yield* load(id, staged.enabled, staging);
        if (afterCheck.manifest === null) {
          yield* cleanupStaging;
          return yield* failure(operation, afterCheck.manifestErrors.join(" "), id);
        }
        const target = path.join(directory, id);
        const previous = path.join(directory, `.previous-${id}.${NodeCrypto.randomUUID()}`);
        const hadPrevious = yield* fs.exists(target).pipe(Effect.orElseSucceed(() => false));
        // Uninterruptible from the swap to the registry: a cancelled import never leaves the
        // running server without its copy, or with a driver for the copy it replaced.
        yield* Effect.gen(function* () {
          yield* Effect.gen(function* () {
            if (hadPrevious) yield* fs.rename(target, previous);
            // A failed swap puts the installed copy back where it was.
            yield* fs
              .rename(staging, target)
              .pipe(
                Effect.tapError(() =>
                  hadPrevious ? fs.rename(previous, target).pipe(Effect.ignore) : Effect.void,
                ),
              );
          }).pipe(
            Effect.mapError((cause) => failure(operation, cause.message, id)),
            Effect.tapError(() => cleanupStaging),
          );
          if (hadPrevious)
            yield* fs.remove(previous, { recursive: true, force: true }).pipe(Effect.ignore);
          // Rebuild the driver on the installed folder, keeping what the check found: running the
          // check again could find something else than what was approved.
          const installed = yield* load(id, checked.enabled);
          entries.set(
            id,
            checked.status === "available"
              ? (yield* sameManifest(path.join(directory, id))) && installed.manifest !== null
                ? yield* withDriver(
                    { ...installed, account: checked.account },
                    installed.manifest!,
                    checked.version!,
                    checked.checkedAt!,
                  )
                : yield* check(installed)
              : {
                  ...installed,
                  status: checked.status,
                  version: checked.version,
                  account: checked.account,
                  problems: checked.problems,
                  checkedAt: checked.checkedAt,
                },
          );
        }).pipe(Effect.uninterruptible);
        return snapshot();
      }),
    );
  });

  const remove: PluginService["Service"]["remove"] = Effect.fn("PluginService.remove")(
    function* (id) {
      return yield* lock.withPermits(1)(
        Effect.gen(function* () {
          const folder = yield* findFolder(id, "plugins.remove");
          yield* fs
            .remove(path.join(directory, folder), { recursive: true, force: true })
            .pipe(Effect.mapError((cause) => failure("plugins.remove", cause.message, id)));
          entries.delete(folder);
          const disabled = yield* readDisabled;
          if (disabled.delete(folder)) yield* writeDisabled(disabled);
          const known = yield* readKnownMarkers;
          if (Object.hasOwn(known, folder)) {
            const { [folder]: _removed, ...rest } = known;
            yield* writeKnownMarkers(rest);
          }
          return snapshot();
        }),
      );
    },
  );

  const setEnabled: PluginService["Service"]["setEnabled"] = Effect.fn("PluginService.setEnabled")(
    function* (id, enabled) {
      return yield* lock.withPermits(1)(
        Effect.gen(function* () {
          const folder = yield* findFolder(id, "plugins.setEnabled");
          const disabled = yield* readDisabled;
          if (enabled) disabled.delete(folder);
          else disabled.add(folder);
          yield* writeDisabled(disabled);
          const entry = yield* load(folder, enabled);
          entries.set(folder, enabled ? yield* check(entry) : entry);
          return snapshot();
        }),
      );
    },
  );

  const recheck: PluginService["Service"]["recheck"] = Effect.fn("PluginService.recheck")(
    function* (id) {
      return yield* lock.withPermits(1)(
        Effect.gen(function* () {
          const folder = yield* findFolder(id, "plugins.recheck");
          // Read the folder again: someone may have edited the manifest in place.
          const entry = yield* load(folder, entries.get(folder)!.enabled);
          entries.set(folder, yield* check(entry));
          return snapshot();
        }),
      );
    },
  );

  const drivers = VcsPluginDrivers.of({
    current: Deferred.await(startupChecks).pipe(
      Effect.timeoutOption(STARTUP_CHECK_WAIT),
      Effect.map(() => {
        const available = new Map<VcsDriverKind, VcsDriver.VcsDriver["Service"]>();
        for (const entry of entries.values()) {
          const manifest = vcsManifest(entry);
          if (entry.driver && manifest) available.set(manifest.id, entry.driver);
        }
        return available;
      }),
    ),
    hasAny: () =>
      [...entries.values()].some((entry) => vcsManifest(entry) !== null && entry.enabled),
    describe: (kind) => {
      for (const entry of entries.values()) {
        const manifest = vcsManifest(entry);
        if (entry.driver && manifest?.id === kind)
          return {
            label: manifest.label,
            markers: manifest.detect.markers,
            // Recovery checks the branch is still there before checking it out again.
            recreatesWorktrees:
              supportsWorktrees(manifest) &&
              manifest.commands.attachWorktree !== undefined &&
              manifest.commands.listRefs !== undefined,
          };
      }
      return undefined;
    },
    changes: Stream.fromPubSub(changes),
    markers: () =>
      [...entries.values()].flatMap((entry) =>
        entry.driver ? (vcsManifest(entry)?.detect.markers ?? []) : [],
      ),
    installedMarkers: () => [...entries.values()].flatMap((entry) => entry.markers),
    available: () =>
      [...entries.values()].flatMap((entry) => {
        const manifest = vcsManifest(entry);
        return entry.driver && manifest
          ? [{ markers: manifest.detect.markers, worktrees: supportsWorktrees(manifest) }]
          : [];
      }),
  });
  const hosts = HostPluginDrivers.of({
    entries: hostEntries,
    ready: Deferred.await(startupChecks).pipe(
      Effect.timeoutOption(STARTUP_CHECK_WAIT),
      Effect.asVoid,
    ),
    changes: Stream.fromPubSub(changes),
    subscribeChanges: PubSub.subscribe(changes).pipe(Effect.map(Stream.fromSubscription)),
  });

  // Read when asked, from the caller's services: the project list is not this service's own.
  const withUncheckpointedProjects = Effect.fnUntraced(function* (result: PluginListResult) {
    const nativeOnly = new Set(
      [...entries.values()].flatMap((entry) => {
        const manifest = vcsManifest(entry);
        return entry.driver !== null &&
          manifest !== null &&
          entry.enabled &&
          checkpointStrategies(manifest).length > 0 &&
          checkpointStrategies(manifest).every((strategy) => strategy === "native")
          ? [manifest.id]
          : [];
      }),
    );
    const store = yield* Effect.serviceOption(ProjectStoreV2);
    const registry = yield* Effect.serviceOption(VcsDriverRegistry);
    if (nativeOnly.size === 0 || Option.isNone(store) || Option.isNone(registry)) return result;
    const projects = yield* store.value.list().pipe(Effect.orElseSucceed(() => []));
    const real = (folder: string) =>
      fs.realPath(folder).pipe(Effect.orElseSucceed(() => path.resolve(folder)));
    const uncheckpointed = new Map<string, Array<{ projectId: string; title: string }>>();
    for (const project of projects) {
      if (project.archivedAt !== null) continue;
      // The repository the project's turns use, so a closer Git or plugin repository wins.
      const handle = yield* registry.value
        .detect({ cwd: project.workspaceRoot })
        .pipe(Effect.orElseSucceed(() => null));
      if (handle === null || !nativeOnly.has(handle.kind)) continue;
      if ((yield* real(handle.repository.rootPath)) !== (yield* real(project.workspaceRoot)))
        uncheckpointed
          .set(handle.kind, uncheckpointed.get(handle.kind) ?? [])
          .get(handle.kind)!
          .push({ projectId: project.projectId, title: project.title });
    }
    return {
      ...result,
      plugins: result.plugins.map((plugin) => {
        const projects = uncheckpointed.get(plugin.id);
        return projects === undefined ? plugin : { ...plugin, uncheckpointedProjects: projects };
      }),
    };
  });

  const announced =
    <Args extends ReadonlyArray<unknown>>(
      mutation: (...args: Args) => Effect.Effect<PluginListResult, PluginError>,
    ) =>
    (...args: Args) =>
      mutation(...args).pipe(
        Effect.tap(() => announce),
        Effect.flatMap(withUncheckpointedProjects),
      );

  return Context.make(
    PluginService,
    PluginService.of({
      list: Effect.suspend(() => withUncheckpointedProjects(snapshot())),
      importFolder: announced(importFolder),
      remove: announced(remove),
      setEnabled: announced(setEnabled),
      recheck: announced(recheck),
    }),
  ).pipe(Context.add(VcsPluginDrivers, drivers), Context.add(HostPluginDrivers, hosts));
});

export const layer = Layer.effectContext(make);

/**
 * For commands that run without the server, such as `t3 project add`: the installed plugins'
 * markers, read from their manifests, so folder walks skip a plugin's repository. No plugin is
 * checked or run, so none is available.
 */
export const layerInstalledMarkers = Layer.effect(
  VcsPluginDrivers,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = path.join(config.baseDir, "plugins");
    const names = yield* fs
      .readDirectory(directory)
      .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    const markers: string[] = [];
    // Set-aside copies and imports in progress start with a dot.
    for (const name of names.filter((entry) => !entry.startsWith(".")).toSorted()) {
      const read = yield* readManifest(fs, path, path.join(directory, name));
      // A valid manifest names its own markers; remembered ones guard only while it is invalid,
      // as the server judges it: its id matching the folder, and the files it names present.
      const valid =
        read.manifest !== null &&
        read.manifest.id === name &&
        (yield* checkPluginFiles(fs, path, path.join(directory, name), read.manifest)).length === 0;
      if (valid && read.manifest !== null) {
        if (read.manifest.kind === "vcs") markers.push(...read.manifest.detect.markers);
        continue;
      }
      markers.push(...read.markers);
      const known = yield* readKnownMarkersFile(fs, path.join(directory, MARKERS_FILE_NAME));
      if (Object.hasOwn(known, name)) markers.push(...known[name]!);
    }
    return VcsPluginDrivers.of({
      current: Effect.succeed(new Map()),
      hasAny: () => false,
      markers: () => [],
      installedMarkers: () => [...new Set(markers)],
      available: () => [],
      describe: () => undefined,
      changes: Stream.empty,
    });
  }),
);

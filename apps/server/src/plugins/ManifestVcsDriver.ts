// oxlint-disable effecttsgo/node-builtin-import -- Synchronous digests and random temp file names.
import * as NodeCrypto from "node:crypto";
import * as NodeOS from "node:os";

import {
  GitCommandError,
  VcsPluginListChangedFilesOutput,
  VcsPluginListCommitsOutput,
  VcsPluginListRevisionFilesOutput,
  VcsPluginCommitOutput,
  VcsPluginHeadOutput,
  VcsPluginPullOutput,
  VcsPluginPushOutput,
  VcsPluginRefsOutput,
  VcsPluginListRemotesOutput,
  VcsPluginStatusOutput,
  VcsPluginCreateWorktreeOutput,
  VcsPluginListWorktreesOutput,
  VcsUnsupportedOperationError,
  type VcsError,
  type VcsPluginManifest,
  type VcsRef,
  type VcsStatusResult,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Cause from "effect/Cause";
import * as Exit from "effect/Exit";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";

import { makeIsServerInternalPath } from "../auth/serverInternalPaths.ts";
import * as VcsDriver from "../vcs/VcsDriver.ts";
import { worktreeProjectFolder } from "../workspace/worktreeProjectPath.ts";
import {
  CHANGED_FILES_MAX_BYTES,
  filterPatch,
  makePluginCheckpoints,
} from "./pluginCheckpoints.ts";
import { pluginMarksBeforeGit, withoutFirmlink } from "./VcsPluginDrivers.ts";
import { makePluginCommandRunner, type PluginCommandRunner } from "./pluginCommandRunner.ts";
import { makePluginRefList } from "./pluginRefLists.ts";
import {
  makePluginReview,
  pickDefaultBaseRef,
  pluginExpandableReviewSources,
  pluginReviewSources,
} from "./pluginReview.ts";
import {
  checkpointStrategies,
  supportsWorktrees,
  usesPlaceholder,
  type ManifestCommandName,
} from "./pluginManifest.ts";

export interface ManifestVcsDriverInput {
  readonly directory: string;
  readonly manifest: VcsPluginManifest;
  readonly reportError: (operation: string, message: string) => Effect.Effect<void>;
  /** The folder new worktrees go in, as Settings → Worktrees picks it for Git. */
  readonly worktreesDirectory: Effect.Effect<string | null>;
  /** Marker paths of every installed plugin, so a checkpoint restore can tell their checkouts. */
  readonly installedMarkers?: () => ReadonlyArray<string>;
  /** Kept across rebuilds of the plugin's driver, so its native snapshots and new worktrees
   * stay serialized. */
  readonly locks?: { readonly native: Semaphore.Semaphore; readonly creating: Semaphore.Semaphore };
}

const PATCH_TIMEOUT_MS = 120_000;
// As Git's background fetch: a hung transport must not hold a process slot for good.
const BACKGROUND_FETCH_TIMEOUT_MS = 5 * 60_000;
// A rename holds its workspace's other entry actions; a working one, even of a large folder, ends
// well before this, so it stops only a hung one.
const RENAME_TIMEOUT_MS = 600_000;
// As Git's: a file shown whole around a change.
const EXPAND_FILE_MAX_BYTES = 1024 * 1024;
// Commands after which the shared ref and worktree lists are read again. `fetchRemote` runs in the
// background on an interval and `commit` changes no name, so neither drops them; opening the branch
// picker reads afresh anyway.
const CHANGES_REFS: ReadonlySet<ManifestCommandName> = new Set([
  "createBranch",
  "checkoutBranch",
  "renameBranch",
  "createWorktree",
  "removeWorktree",
  "attachWorktree",
  "fetchBase",
  "fetchRefs",
  "forgetRefs",
  "pull",
  "push",
]);
// T3 Code never changes a plugin's remotes; read again after a while for a change made outside it,
// as Git's repository identity is.
const REMOTES_TTL = Duration.minutes(15);

/** Marker probes only: detection never starts a process. */
const detectMarkerRoot = Effect.fn("ManifestVcsDriver.detectMarkerRoot")(function* (
  fs: FileSystem.FileSystem,
  path: Path.Path,
  markers: ReadonlyArray<string>,
  cwd: string,
) {
  let folder = path.resolve(cwd);
  while (true) {
    for (const marker of markers) {
      if (yield* fs.exists(path.join(folder, marker)).pipe(Effect.orElseSucceed(() => false)))
        return { root: folder, marker };
    }
    const parent = path.dirname(folder);
    if (parent === folder) return null;
    folder = parent;
  }
});

export const makeManifestVcsDriver = Effect.fn("ManifestVcsDriver.make")(function* (
  input: ManifestVcsDriverInput,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { manifest } = input;
  const kind = manifest.id;
  const commandRunner = yield* makePluginCommandRunner(input);
  // Filled in below, once the lists exist; a command that changes refs drops them however it ends.
  let dropRefLists: Effect.Effect<void> = Effect.void;
  const afterRefChange =
    (command: ManifestCommandName) =>
    <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      CHANGES_REFS.has(command)
        ? Effect.ensuring(
            effect,
            Effect.suspend(() => dropRefLists),
          )
        : effect;
  const runner: PluginCommandRunner = {
    ...commandRunner,
    run: (command, options) => commandRunner.run(command, options).pipe(afterRefChange(command)),
    runJson: (command, schema, options) =>
      commandRunner.runJson(command, schema, options).pipe(afterRefChange(command)),
  };

  const unsupported = (operation: string, detail: string) =>
    new VcsUnsupportedOperationError({ operation, kind, detail });
  const toCommandError =
    (operation: string, cwd: string) =>
    (error: VcsError): GitCommandError =>
      new GitCommandError({
        vcs: kind,
        operation: `${kind}.${operation}`,
        command: operation,
        cwd,
        // A failed command's reason is its last stderr line, as the plugin guide promises; the
        // script path and exit code stay in the cause.
        detail:
          error._tag === "VcsUnsupportedOperationError" || error._tag === "VcsProcessExitError"
            ? error.detail
            : error.message,
        cause: error,
      });

  const attachWorktree = Effect.fn("ManifestVcsDriver.attachWorktree")(function* (
    cwd: string,
    root: string,
    worktreePath: string,
    ref: string,
  ) {
    if (manifest.commands.attachWorktree === undefined)
      return yield* new GitCommandError({
        vcs: kind,
        operation: `${kind}.attachWorktree`,
        command: "attachWorktree",
        cwd,
        detail: `${manifest.label} cannot check out an existing branch into a new worktree.`,
      });
    yield* runner
      .run("attachWorktree", {
        cwd,
        values: { repositoryRoot: root, worktreePath, ref },
        timeoutMs: null,
      })
      .pipe(Effect.mapError(toCommandError("attachWorktree", cwd)));
    return ref;
  });

  // A folder reached through a symlink has its marker above the physical path, not the alias.
  // The repository is where the folder physically is: an alias inside one repository that
  // points into another belongs to the other.
  const detect = Effect.fnUntraced(function* (cwd: string) {
    const found = yield* detectMarkerRoot(fs, path, manifest.detect.markers, cwd);
    const real = yield* fs.realPath(cwd).pipe(Effect.orElseSucceed(() => path.resolve(cwd)));
    if (real === path.resolve(cwd)) return found;
    const physical = yield* detectMarkerRoot(fs, path, manifest.detect.markers, real);
    if (physical === null) return found;
    if (found === null) return physical;
    const foundReal = yield* fs.realPath(found.root).pipe(Effect.orElseSucceed(() => found.root));
    return foundReal === physical.root ? found : physical;
  });
  // macOS firmlinks: `/System/Volumes/Data/Users/…` and `/Users/…` are one folder, and
  // `realPath` keeps whichever spelling it was given. The prefix goes only when both spellings
  // are the same folder on disk, which is never so elsewhere or for paths that are not firmlinked.
  const real = Effect.fnUntraced(function* (target: string) {
    const resolved = yield* fs
      .realPath(target)
      .pipe(Effect.orElseSucceed(() => path.resolve(target)));
    return yield* withoutFirmlink(fs, resolved);
  });

  const repositoryRoot = Effect.fn("ManifestVcsDriver.repositoryRoot")(function* (cwd: string) {
    const found = yield* detect(cwd);
    if (found === null)
      return yield* unsupported("repositoryRoot", `No ${manifest.label} repository at ${cwd}.`);
    return found.root;
  });

  const repositoryRootForRefs = (cwd: string) =>
    repositoryRoot(cwd).pipe(Effect.mapError(toCommandError("listRefs", cwd)));
  const listedWorktrees = Effect.fnUntraced(function* (cwd: string) {
    if (!runner.has("listWorktrees")) return [];
    const out = yield* json("listWorktrees", VcsPluginListWorktreesOutput, cwd);
    const relative = out.worktrees.find((worktree) => !path.isAbsolute(worktree.path));
    if (relative !== undefined)
      return yield* new GitCommandError({
        vcs: kind,
        operation: `${kind}.listWorktrees`,
        command: "listWorktrees",
        cwd,
        detail: `listWorktrees returned "${relative.path}", which is not an absolute path.`,
      });
    return out.worktrees;
  });
  const listWorktreePaths = (cwd: string) =>
    listedWorktrees(cwd).pipe(Effect.map((worktrees) => worktrees.map((entry) => entry.path)));

  const json = <S extends Parameters<PluginCommandRunner["runJson"]>[1]>(
    command: Parameters<PluginCommandRunner["runJson"]>[0],
    schema: S,
    cwd: string,
    values: Readonly<Record<string, string | undefined>> = {},
    timeoutMs?: number | null,
    anyOutput = false,
  ) =>
    repositoryRoot(cwd).pipe(
      Effect.flatMap((root) =>
        runner.runJson(command, schema, {
          cwd,
          values: { repositoryRoot: root, ...values },
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          ...(anyOutput ? { anyOutput } : {}),
        }),
      ),
      Effect.mapError(toCommandError(command, cwd)),
    );

  // Per checkout, until the driver is rebuilt as the plugin is turned on, off or rechecked.
  // Failures are not kept: a run that timed out under load would hide the host until then.
  // Keyed by the marker file and the physical root, so a checkout put where another one was
  // gets its own answer; the root is the key's last part.
  const remotes = yield* makePluginRefList(
    (key: string) =>
      Effect.all({
        listed: json(
          "listRemotes",
          VcsPluginListRemotesOutput,
          key.slice(key.lastIndexOf("\0") + 1),
        ),
        observedAt: DateTime.now,
      }),
    REMOTES_TTL,
  );

  /** A command whose stdout is plain text, such as a patch. */
  const text = (
    command: Parameters<PluginCommandRunner["run"]>[0],
    cwd: string,
    values: Readonly<Record<string, string | undefined>> = {},
    timeoutMs?: number | null,
    maxOutputBytes?: number,
  ) =>
    repositoryRoot(cwd).pipe(
      Effect.flatMap((root) =>
        runner.run(command, {
          cwd,
          values: { repositoryRoot: root, ...values },
          ...(timeoutMs !== undefined ? { timeoutMs } : {}),
          ...(maxOutputBytes !== undefined ? { maxOutputBytes } : {}),
        }),
      ),
      Effect.map((output) => output.stdout),
      Effect.mapError(toCommandError(command, cwd)),
    );

  // One path per line, so a name with a line break cannot be listed unambiguously.
  const pathsFileText = Effect.fnUntraced(function* (
    paths: ReadonlyArray<string> | undefined,
    cwd: string,
  ) {
    if (paths === undefined) return undefined;
    const broken = paths.find((entry) => /[\r\n]/.test(entry));
    if (broken !== undefined)
      return yield* new GitCommandError({
        vcs: kind,
        operation: `${kind}.pathsFile`,
        command: "pathsFile",
        cwd,
        detail: `${manifest.label} takes one path per line, so a name with a line break cannot be listed.`,
      });
    return paths.join("\n");
  });

  // Long text reaches the command as a file, never as an argument.
  const withTextFile = <A, E, R>(
    text: string | undefined,
    use: (file: string | undefined) => Effect.Effect<A, E, R>,
  ) =>
    text === undefined
      ? use(undefined)
      : Effect.acquireUseRelease(
          Effect.gen(function* () {
            const file = path.join(NodeOS.tmpdir(), `t3-plugin-${NodeCrypto.randomUUID()}.txt`);
            yield* fs.writeFileString(file, text).pipe(Effect.orDie);
            return file;
          }),
          use,
          (file) => fs.remove(file, { force: true }).pipe(Effect.ignore),
        );

  const status = Effect.fn("ManifestVcsDriver.status")(function* (cwd: string) {
    const out = yield* json("status", VcsPluginStatusOutput, cwd);
    const root = yield* repositoryRoot(cwd).pipe(Effect.orElseSucceed(() => undefined));
    const files = (out.files ?? []).map((file) => ({
      path: file.path,
      insertions: file.insertions ?? 0,
      deletions: file.deletions ?? 0,
      ...(file.untracked === true ? { untracked: true } : {}),
    }));
    return {
      isRepo: true,
      hasPrimaryRemote: out.hasPrimaryRemote ?? false,
      isDefaultRef: out.default ?? false,
      refName: out.ref,
      hasWorkingTreeChanges: files.length > 0,
      workingTree: {
        ...(root ? { rootPath: root } : {}),
        files,
        insertions: files.reduce((sum, file) => sum + file.insertions, 0),
        deletions: files.reduce((sum, file) => sum + file.deletions, 0),
      },
      hasUpstream: out.hasUpstream ?? false,
      aheadCount: out.aheadCount ?? 0,
      behindCount: out.behindCount ?? 0,
      ...(out.aheadOfDefaultCount === undefined
        ? {}
        : { aheadOfDefaultCount: out.aheadOfDefaultCount }),
      pr: null,
    } satisfies VcsStatusResult;
  });

  const listRefNames = Effect.fn("ManifestVcsDriver.listRefNames")(function* (cwd: string) {
    if (!runner.has("listRefs")) {
      const current = yield* status(cwd);
      return current.refName === null
        ? []
        : [{ name: current.refName, current: true, default: current.isDefaultRef }];
    }
    return (yield* json("listRefs", VcsPluginRefsOutput, cwd)).refs;
  });
  const refLists = yield* makePluginRefList(listRefNames);
  const pickerWorktrees = yield* makePluginRefList(listedWorktrees);
  dropRefLists = Effect.andThen(refLists.drop, pickerWorktrees.drop);
  // One entry per folder however it is spelled, so a refresh replaces what later reads get.
  const sharedRefNames = (cwd: string, refresh = false) => refLists.get(path.resolve(cwd), refresh);

  const managedWorktreePath = Effect.fn("ManifestVcsDriver.managedWorktreePath")(function* (
    root: string,
    branch: string,
    cwd: string,
  ) {
    const parent = yield* input.worktreesDirectory;
    if (parent === null)
      return yield* new GitCommandError({
        vcs: kind,
        operation: `${kind}.createWorktree`,
        command: "createWorktree",
        cwd,
        detail:
          "The worktree location must be an absolute folder. Change it in Settings → Worktrees.",
      });
    const hash = NodeCrypto.createHash("sha256").update(`${root}\0${branch}`).digest("hex");
    let prefix = "";
    // Only plain characters: `\` and `:` are separators or drives on Windows.
    for (const character of branch.replace(/[^A-Za-z0-9._-]/g, "-")) {
      if (Buffer.byteLength(prefix + character) > 23) break;
      prefix += character;
    }
    const base = path.join(parent, path.basename(root), `${prefix}-${hash.slice(0, 16)}`);
    let candidate = base;
    for (
      let suffix = 2;
      yield* fs.exists(candidate).pipe(Effect.orElseSucceed(() => false));
      suffix++
    )
      candidate = `${base}-${suffix}`;
    return candidate;
  });

  const commands = manifest.commands;
  // One creation at a time: the occupancy check and the plugin's command are not one step.
  const creating = input.locks?.creating ?? (yield* Semaphore.make(1));
  const workflow: VcsDriver.VcsWorkflowOps = {
    status: (request) => status(request.cwd),
    ...(commands.readHead && {
      readHead: Effect.fn("ManifestVcsDriver.readHead")(function* (request) {
        return (yield* json("readHead", VcsPluginHeadOutput, request.cwd)).ref;
      }),
    }),
    listRefs: Effect.fn("ManifestVcsDriver.listRefs")(function* (request) {
      const query = request.query?.toLowerCase();
      const refresh = request.refresh === true;
      const [worktrees, listed] = yield* Effect.all(
        [
          (request.live === true
            ? listedWorktrees(request.cwd)
            : pickerWorktrees.get(path.resolve(request.cwd), refresh)
          ).pipe(Effect.orElseSucceed(() => [])),
          request.live === true ? listRefNames(request.cwd) : sharedRefNames(request.cwd, refresh),
        ],
        { concurrency: 2 },
      );
      // Where each branch is checked out, when the plugin's worktree list says.
      const checkedOut = new Map(
        worktrees.flatMap((worktree) =>
          worktree.ref === undefined ? [] : [[worktree.ref, worktree.path] as const],
        ),
      );
      const refs: VcsRef[] = listed
        .filter((ref) => {
          if (request.refKind === "local" && ref.remote) return false;
          if (request.refKind === "remote" && !ref.remote) return false;
          return query === undefined || ref.name.toLowerCase().includes(query);
        })
        .map((ref) => ({
          name: ref.name,
          current: ref.current ?? false,
          isDefault: ref.default ?? false,
          worktreePath: checkedOut.get(ref.name) ?? null,
          ...(ref.remote !== undefined ? { isRemote: ref.remote } : {}),
          ...(ref.remoteName !== undefined ? { remoteName: ref.remoteName } : {}),
        }));
      const start = request.cursor ?? 0;
      const end = request.limit === undefined ? refs.length : start + request.limit;
      return {
        refs: refs.slice(start, end),
        isRepo: true,
        isAtRepositoryRoot:
          (yield* real(request.cwd)) === (yield* real(yield* repositoryRootForRefs(request.cwd))),
        hasPrimaryRemote: false,
        nextCursor: end < refs.length ? end : null,
        totalCount: refs.length,
      };
    }),
    ...(commands.commit && {
      commit: Effect.fn("ManifestVcsDriver.commit")(function* (request) {
        if (request.commitMessage === undefined)
          return yield* new GitCommandError({
            vcs: kind,
            operation: `${kind}.commit`,
            command: "commit",
            cwd: request.cwd,
            detail: `Write a commit message: ${manifest.label} commits need one.`,
          });
        if (request.filePaths && !usesPlaceholder(commands.commit, "pathsFile"))
          return yield* new GitCommandError({
            vcs: kind,
            operation: `${kind}.commit`,
            command: "commit",
            cwd: request.cwd,
            detail: `${manifest.label} commits every change; it cannot commit only the selected files.`,
          });
        // "Commit all" lists every changed file, so {pathsFile} always names what to commit.
        const paths =
          request.filePaths ??
          (usesPlaceholder(commands.commit, "pathsFile")
            ? ((yield* json("status", VcsPluginStatusOutput, request.cwd)).files ?? []).map(
                (file) => file.path,
              )
            : undefined);
        const pathsText = yield* pathsFileText(paths, request.cwd);
        const out = yield* withTextFile(request.commitMessage, (messageFile) =>
          withTextFile(pathsText, (pathsFile) =>
            json(
              "commit",
              VcsPluginCommitOutput,
              request.cwd,
              { messageFile, pathsFile },
              // Hooks and large checkouts can run long, as `git commit` may.
              null,
              true,
            ),
          ),
        );
        return {
          status: "created" as const,
          ...(out.commitSha !== undefined ? { commitSha: out.commitSha } : {}),
          ...(out.subject !== undefined ? { subject: out.subject } : {}),
        };
      }),
    }),
    ...(commands.log && {
      recentCommitSubjects: Effect.fn("ManifestVcsDriver.recentCommitSubjects")(
        function* (request) {
          return (yield* text("log", request.cwd))
            .split(/\r?\n/)
            .map((line) => line.trim())
            .filter((line) => line.length > 0)
            .slice(0, 20);
        },
      ),
    }),
    ...(commands.createBranch && {
      createBranch: Effect.fn("ManifestVcsDriver.createBranch")(function* (request) {
        const root = yield* repositoryRoot(request.cwd).pipe(
          Effect.mapError(toCommandError("createBranch", request.cwd)),
        );
        yield* runner
          .run("createBranch", {
            cwd: request.cwd,
            values: { repositoryRoot: root, newRef: request.refName },
          })
          .pipe(Effect.mapError(toCommandError("createBranch", request.cwd)));
      }),
    }),
    ...(commands.checkoutBranch && {
      checkoutBranch: Effect.fn("ManifestVcsDriver.checkoutBranch")(function* (request) {
        const failed = toCommandError("checkoutBranch", request.cwd);
        const root = yield* repositoryRoot(request.cwd).pipe(Effect.mapError(failed));
        // Network work: no deadline, as `git fetch` has none.
        yield* runner
          .run("checkoutBranch", {
            cwd: request.cwd,
            values: { repositoryRoot: root, newRef: request.refName, baseRef: request.baseRef },
            timeoutMs: null,
          })
          .pipe(Effect.mapError(failed));
      }),
    }),
    ...(commands.renameBranch && {
      renameBranch: Effect.fn("ManifestVcsDriver.renameBranch")(function* (request) {
        const failed = toCommandError("renameBranch", request.cwd);
        const root = yield* repositoryRoot(request.cwd).pipe(Effect.mapError(failed));
        const branch =
          request.exactName === true || request.oldBranch === request.newBranch
            ? request.newBranch
            : freeBranchName(
                request.newBranch,
                (yield* listRefNames(request.cwd))
                  .filter((ref) => !ref.remote && ref.name !== request.oldBranch)
                  .map((ref) => ref.name),
              );
        if (branch === null)
          return yield* new GitCommandError({
            vcs: kind,
            operation: `${kind}.renameBranch`,
            command: "renameBranch",
            cwd: request.cwd,
            detail: `No free branch name like ${request.newBranch}.`,
          });
        if (branch === request.oldBranch) return { branch };
        yield* runner
          .run("renameBranch", {
            cwd: request.cwd,
            values: { repositoryRoot: root, oldRef: request.oldBranch, newRef: branch },
          })
          .pipe(Effect.mapError(failed));
        return { branch };
      }),
    }),
    ...(commands.fetchBase && {
      fetchWorktreeBase: Effect.fn("ManifestVcsDriver.fetchWorktreeBase")(function* (request) {
        // Network work: no deadline, as `git fetch` has none.
        const baseRef = (yield* text(
          "fetchBase",
          request.cwd,
          { ref: request.refName },
          null,
        )).trim();
        if (baseRef === "")
          return yield* new GitCommandError({
            vcs: kind,
            operation: `${kind}.fetchBase`,
            command: "fetchBase",
            cwd: request.cwd,
            detail: "fetchBase printed no ref to start the worktree from.",
          });
        return { baseRef };
      }),
    }),
    ...(commands.fetchRemote && {
      fetchRemote: Effect.fn("ManifestVcsDriver.fetchRemote")(function* (request) {
        yield* text("fetchRemote", request.cwd, {}, BACKGROUND_FETCH_TIMEOUT_MS);
      }),
    }),
    ...(commands.fetchRefs && {
      fetchRefs: Effect.fn("ManifestVcsDriver.fetchRefs")(function* (request) {
        const { refPrefix } = request;
        // A CLI could take a leading `-` for an option.
        if (refPrefix === "" || refPrefix.startsWith("-"))
          return yield* new GitCommandError({
            vcs: kind,
            operation: `${kind}.fetchRefs`,
            command: "fetchRefs",
            cwd: request.cwd,
            detail: `"${refPrefix}" cannot start branch names to fetch.`,
          });
        // Only a plugin that can forget them needs to know which branches this fetch brought. A
        // list that fails leaves the fetch alone and reports none, so they all stay.
        const remoteNames = commands.forgetRefs
          ? listRefNames(request.cwd).pipe(
              Effect.map((refs) => new Set(refs.flatMap((ref) => (ref.remote ? [ref.name] : [])))),
              Effect.tapError((cause) =>
                Effect.logWarning("Could not list branches around a fetch by prefix", { cause }),
              ),
              Effect.option,
            )
          : Effect.succeedNone;
        const before = yield* remoteNames;
        // Network work: no deadline, as `git fetch` has none.
        const fetched = yield* Effect.exit(text("fetchRefs", request.cwd, { refPrefix }, null));
        // A fetch that fails late, such as one that found no match in the folder it fetched, may
        // still have brought branches.
        let failure: GitCommandError | undefined;
        if (Exit.isFailure(fetched)) {
          const error = Cause.findErrorOption(fetched.cause);
          // An interruption or a defect is not a command failure.
          if (Option.isNone(error)) return yield* Effect.failCause(fetched.cause);
          failure = error.value;
        }
        const after = Option.isNone(before) ? before : yield* remoteNames;
        const brought =
          Option.isNone(before) || Option.isNone(after)
            ? []
            : [...after.value].filter((name) => !before.value.has(name));
        return failure === undefined ? { brought } : { brought, failure };
      }),
    }),
    ...(commands.forgetRefs && {
      forgetRefs: Effect.fn("ManifestVcsDriver.forgetRefs")(function* (request) {
        // One name per line, so a name with a line break cannot be listed unambiguously.
        const names = request.refNames.filter((name) => !/[\r\n]/.test(name));
        if (names.length === 0) return;
        // Each name ends its line, so a reader that needs a final newline sees the last one.
        yield* withTextFile(`${names.join("\n")}\n`, (refsFile) =>
          text("forgetRefs", request.cwd, { refsFile }, PATCH_TIMEOUT_MS),
        );
      }),
    }),
    ...(commands.renamePath && {
      renamePath: Effect.fn("ManifestVcsDriver.renamePath")(function* (request) {
        const failed = toCommandError("renamePath", request.cwd);
        const root = yield* repositoryRoot(request.cwd).pipe(Effect.mapError(failed));
        const realRoot = yield* real(root);
        // Only the folder resolves: the entry itself may be a symbolic link, renamed as a link.
        const repositoryPath = Effect.fnUntraced(function* (target: string) {
          const folder = yield* real(path.dirname(target));
          const relative = path.relative(realRoot, path.join(folder, path.basename(target)));
          return relative === "" ||
            relative === ".." ||
            relative.startsWith(`..${path.sep}`) ||
            path.isAbsolute(relative)
            ? null
            : relative.split(path.sep).join("/");
        });
        const oldPath = yield* repositoryPath(request.oldPath);
        const newPath = yield* repositoryPath(request.newPath);
        if (oldPath === null || newPath === null)
          return yield* new GitCommandError({
            vcs: kind,
            operation: `${kind}.renamePath`,
            command: "renamePath",
            cwd: request.cwd,
            detail: `${request.oldPath} is not inside the ${manifest.label} repository at ${root}.`,
          });
        yield* runner
          .run("renamePath", {
            // The paths are relative to the root, so the command runs there.
            cwd: root,
            values: { repositoryRoot: root, oldPath, newPath },
            // Stopped halfway, a rename would leave entries moved on disk but not recorded.
            timeoutMs: RENAME_TIMEOUT_MS,
          })
          .pipe(Effect.mapError(failed));
      }),
    }),
    ...(commands.diff && {
      workingDiff: Effect.fn("ManifestVcsDriver.workingDiff")(function* (request) {
        // An empty {pathsFile} asks for every change, so an empty selection never reaches it.
        if (request.filePaths?.length === 0) return "";
        const patch = yield* withTextFile(
          (yield* pathsFileText(request.filePaths, request.cwd)) ?? "",
          // A commit message is written from every change, whitespace too.
          (pathsFile) => text("diff", request.cwd, { pathsFile, ignoreWhitespace: "false" }),
        );
        // A diff that takes no file list prints every change; only the selected ones may go on.
        return request.filePaths && !usesPlaceholder(commands.diff, "pathsFile")
          ? filterPatch(patch, new Set(request.filePaths))
          : patch;
      }),
    }),
    ...(commands.push && {
      push: Effect.fn("ManifestVcsDriver.push")(function* (request) {
        const out = yield* json("push", VcsPluginPushOutput, request.cwd, {}, null, true);
        return {
          status: "pushed" as const,
          ...(out.branch !== undefined ? { branch: out.branch } : {}),
          ...(out.upstreamBranch !== undefined ? { upstreamBranch: out.upstreamBranch } : {}),
        };
      }),
    }),
    ...(commands.pull && {
      pull: Effect.fn("ManifestVcsDriver.pull")(function* (request) {
        const out = yield* json("pull", VcsPluginPullOutput, request.cwd, {}, null, true);
        return {
          status: out.status ?? "pulled",
          refName: out.ref ?? (yield* status(request.cwd)).refName ?? "HEAD",
          upstreamRef: out.upstreamRef ?? null,
        };
      }),
    }),
    ...(supportsWorktrees(manifest) && {
      createWorktree: Effect.fn("ManifestVcsDriver.createWorktree")(function* (request) {
        const root = yield* repositoryRoot(request.cwd).pipe(
          Effect.mapError(toCommandError("createWorktree", request.cwd)),
        );
        const newRef = request.newRefName ?? request.refName;
        const worktreePath = path.resolve(
          request.cwd,
          request.path ?? (yield* managedWorktreePath(root, newRef, request.cwd)),
        );
        // As `git worktree add`: never into a folder that holds anything, or one that cannot be
        // looked into. The plugin's own command might write over its files.
        const occupied = yield* fs.readDirectory(worktreePath).pipe(
          Effect.map((names) => names.length > 0),
          Effect.catchReason("PlatformError", "NotFound", () => Effect.succeed(false)),
          Effect.orElseSucceed(() => true),
        );
        if (occupied)
          return yield* new GitCommandError({
            vcs: kind,
            operation: `${kind}.createWorktree`,
            command: "createWorktree",
            cwd: request.cwd,
            detail: `${worktreePath} already holds files, so no checkout is created there.`,
          });
        yield* fs
          .makeDirectory(path.dirname(worktreePath), { recursive: true })
          .pipe(Effect.ignore);
        // Without a new ref, as `git worktree add <path> <branch>`: check out the ref that exists.
        const refName =
          request.newRefName === undefined
            ? yield* attachWorktree(request.cwd, root, worktreePath, request.refName)
            : ((yield* json(
                "createWorktree",
                VcsPluginCreateWorktreeOutput,
                request.cwd,
                { worktreePath, newRef, baseRef: request.baseRefName ?? request.refName },
                // Large checkouts can run for many minutes, as `git worktree add` does.
                null,
                true,
              )).ref ?? newRef);
        // A project in a subfolder works in the same subfolder of the new checkout (#12).
        const relative = path.relative(yield* real(root), yield* real(request.cwd));
        const projectPath = yield* worktreeProjectFolder(fs, path, relative, worktreePath);
        return { worktree: { path: worktreePath, projectPath, refName } };
      }, creating.withPermits(1)),
      // The plugin keeps its own worktree list; T3 Code has nothing of its own to forget.
      pruneWorktrees: () => Effect.void,
      removeWorktree: Effect.fn("ManifestVcsDriver.removeWorktree")(function* (request) {
        const root = yield* repositoryRoot(request.cwd).pipe(
          Effect.mapError(toCommandError("removeWorktree", request.cwd)),
        );
        // As for Git: a path inside a checkout, such as a project subfolder, names the whole
        // checkout. A folder already gone is passed as given.
        const requested = path.resolve(request.cwd, request.path);
        const marked = yield* detect(requested);
        // Without the plugin's own list, only a folder with its marker is a worktree.
        if (marked === null && !runner.has("listWorktrees"))
          return yield* new GitCommandError({
            vcs: kind,
            operation: `${kind}.removeWorktree`,
            command: "removeWorktree",
            cwd: request.cwd,
            detail: `${requested} is not a ${manifest.label} worktree.`,
          });
        const listed = runner.has("listWorktrees") ? yield* listWorktreePaths(request.cwd) : [];
        const isListed = Effect.fnUntraced(function* (candidate: string) {
          const realCandidate = yield* real(candidate);
          for (const entry of listed) {
            if (path.resolve(entry) === candidate || (yield* real(entry)) === realCandidate)
              return true;
          }
          return false;
        });
        // A listed path names that checkout itself, never one around it that a stale entry's
        // folder happens to sit in.
        // A `.git` or another plugin's marker nearer than this one's makes the path that
        // repository's, not the checkout's.
        const owned =
          marked !== null &&
          (yield* pluginMarksBeforeGit(fs, path, requested, manifest.detect.markers, [
            ".git",
            ...(input.installedMarkers?.() ?? []).filter(
              (marker) => !manifest.detect.markers.includes(marker),
            ),
          ]));
        const target =
          (yield* isListed(requested)) || !owned ? requested : (marked?.root ?? requested);
        const refuse = (detail: string) =>
          new GitCommandError({
            vcs: kind,
            operation: `${kind}.removeWorktree`,
            command: "removeWorktree",
            cwd: request.cwd,
            detail,
          });
        const inside = (parent: string, child: string) => {
          const relative = path.relative(parent, child);
          // `..name` is a child; only `..` itself or `../…` leaves the folder.
          return (
            relative === "" ||
            (relative !== ".." &&
              !relative.startsWith(`..${path.sep}`) &&
              !path.isAbsolute(relative))
          );
        };
        // Never the repository T3 Code works from, nor a checkout that holds the caller, however
        // either is spelled.
        const [realTarget, realRoot, realCwd] = [
          yield* real(target),
          yield* real(root),
          yield* real(request.cwd),
        ];
        if (
          target === root ||
          realTarget === realRoot ||
          inside(target, path.resolve(request.cwd)) ||
          inside(realTarget, realCwd)
        )
          return yield* refuse("The repository itself is not a worktree.");
        // A folder still there must be the plugin's checkout, its marker at its own root, forced
        // or not: a stale entry can name a folder put in its place since.
        if (yield* fs.exists(target).pipe(Effect.orElseSucceed(() => true))) {
          const own = yield* detect(target);
          if (own === null || (yield* real(own.root)) !== realTarget)
            return yield* refuse(`${target} is not a ${manifest.label} checkout.`);
        }
        if (runner.has("listWorktrees") && !(yield* isListed(target)))
          return yield* refuse(`${manifest.label} does not list ${target} as a worktree.`);
        // As `git worktree remove` without --force: local work keeps the checkout. Cleanup asks
        // for what it found to hold on this last look too: every command above took time.
        const unchanged = request.onlyIfUnchanged;
        if (unchanged !== undefined) {
          // The listing took time too: a folder gone or put in its place since would have the
          // status below answer for nothing, or for the checkout around it.
          const own = yield* detect(target);
          if (own === null || (yield* real(own.root)) !== realTarget)
            return yield* refuse(`${target} is not the ${manifest.label} checkout it was.`);
        }
        if (
          unchanged !== undefined ||
          (request.force !== true &&
            (yield* fs.exists(target).pipe(Effect.orElseSucceed(() => false))))
        ) {
          // Asked where cleanup asked, so a plugin that lists paths from there names them alike.
          const last = yield* json(
            "status",
            VcsPluginStatusOutput,
            unchanged === undefined ? target : requested,
          );
          if (unchanged !== undefined && last.ref !== unchanged.refName)
            return yield* refuse(`${target} is on another branch than it was.`);
          if (unchanged !== undefined && (last.aheadCount ?? 0) > 0)
            return yield* refuse(`${target} has commits that are not pushed.`);
          // What cleanup walked for a repository of its own is what it saw listed: anything
          // listed since was not looked into.
          const seen = unchanged?.files === undefined ? undefined : new Set(unchanged.files);
          if (seen !== undefined && (last.files ?? []).some((file) => !seen.has(file.path)))
            return yield* refuse(`${target} has files that were not there when it was checked.`);
          // Forced, only untracked files may go.
          const files = (last.files ?? []).filter(
            (file) => request.force !== true || file.untracked !== true,
          );
          if (files.length > 0)
            return yield* refuse(
              `${target} has uncommitted changes (${files.length} ${files.length === 1 ? "file" : "files"}).`,
            );
        }
        yield* runner
          .run("removeWorktree", {
            cwd: request.cwd,
            // `true` only when local changes may go, as with `git worktree remove --force`.
            values: {
              repositoryRoot: root,
              worktreePath: target,
              force: request.force === true ? "true" : "false",
              keepRef: request.keepRef === false ? "false" : "true",
            },
            timeoutMs: null,
          })
          .pipe(Effect.mapError(toCommandError("removeWorktree", request.cwd)));
      }),
    }),
    listWorktrees: Effect.fn("ManifestVcsDriver.listWorktrees")(function* (request) {
      return yield* listWorktreePaths(request.cwd);
    }),
    listWorktreeRefs: Effect.fn("ManifestVcsDriver.listWorktreeRefs")(function* (request) {
      return yield* listedWorktrees(request.cwd);
    }),
  };

  const isServerInternalPath = yield* makeIsServerInternalPath;
  const isInside = (parent: string, child: string) => {
    const relative = path.relative(parent, child);
    return (
      relative === "" ||
      (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
    );
  };
  // As Git reads a checkout file for the diff panel: inside the repository, however linked.
  const readCheckoutFile = Effect.fn("ManifestVcsDriver.readCheckoutFile")(function* (
    cwd: string,
    relativePath: string,
  ) {
    const refuse = (detail: string) =>
      new GitCommandError({
        vcs: kind,
        operation: `${kind}.readCheckoutFile`,
        command: "readCheckoutFile",
        cwd,
        detail,
      });
    const root = yield* repositoryRoot(cwd).pipe(
      Effect.mapError(toCommandError("readCheckoutFile", cwd)),
    );
    const requested = path.resolve(root, relativePath);
    const outside = refuse(`Diff file '${relativePath}' resolves outside the repository.`);
    if (!isInside(root, requested)) return yield* outside;
    const unresolved = () => refuse(`Could not resolve diff file '${relativePath}'.`);
    const [realRoot, realParent] = yield* Effect.all([
      fs.realPath(root),
      fs.realPath(path.dirname(requested)),
    ]).pipe(Effect.mapError(unresolved));
    if (!isInside(realRoot, realParent)) return yield* outside;
    // A link is shown as its target's path, as `readFile` prints it at a revision.
    const link = yield* fs.readLink(requested).pipe(Effect.option);
    if (link._tag === "Some") return link.value;
    const realTarget = yield* fs.realPath(requested).pipe(Effect.mapError(unresolved));
    if (!isInside(realRoot, realTarget)) return yield* outside;
    if (yield* isServerInternalPath(realTarget))
      return yield* refuse(`Diff file '${relativePath}' is not available.`);
    const info = yield* fs
      .stat(realTarget)
      .pipe(Effect.mapError(() => refuse(`Could not inspect diff file '${relativePath}'.`)));
    if (info.type !== "File") return yield* refuse(`Diff path '${relativePath}' is not a file.`);
    if (info.size > BigInt(EXPAND_FILE_MAX_BYTES))
      return yield* refuse(`Diff file '${relativePath}' exceeds the 1 MB expansion limit.`);
    const bytes = yield* fs
      .readFile(realTarget)
      .pipe(Effect.mapError(() => refuse(`Could not read diff file '${relativePath}'.`)));
    // A byte order mark stays, as it does in the revision's copy.
    return new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes);
  });

  // The diff panel's patches may be as large and slow as a checkpoint's.
  const review = yield* makePluginReview({
    manifest,
    reportError: input.reportError,
    readPatch: (cwd, target, ignoreWhitespace) => {
      const read = (
        command: "diff" | "diffBranch" | "diffCommit",
        values: Record<string, string>,
      ) =>
        text(
          command,
          cwd,
          { ...values, ignoreWhitespace: ignoreWhitespace ? "true" : "false" },
          PATCH_TIMEOUT_MS,
          VcsDriver.CHECKPOINT_DIFF_MAX_OUTPUT_BYTES,
        );
      switch (target.kind) {
        // An empty {pathsFile} asks for every change.
        case "working-tree":
          return withTextFile("", (pathsFile) => read("diff", pathsFile ? { pathsFile } : {}));
        case "branch-range":
          return read("diffBranch", { baseRef: target.baseRef });
        case "commit":
          return read("diffCommit", { revision: target.revision });
      }
    },
    listCommits: (cwd, baseRef) =>
      json("listCommits", VcsPluginListCommitsOutput, cwd, { baseRef }),
    readFileAt: (cwd, revision, filePath) =>
      text("readFile", cwd, { revision, path: filePath }, undefined, EXPAND_FILE_MAX_BYTES),
    readCheckoutFile,
    // As checkpoints read it: a long list of changes may print more than most commands.
    checkoutRevision: (cwd) =>
      repositoryRoot(cwd).pipe(
        Effect.flatMap((root) =>
          runner.runJson("listChangedFiles", VcsPluginListChangedFilesOutput, {
            cwd,
            values: { repositoryRoot: root },
            timeoutMs: PATCH_TIMEOUT_MS,
            maxOutputBytes: CHANGED_FILES_MAX_BYTES,
          }),
        ),
        Effect.map((out) => out.revision),
        Effect.mapError(toCommandError("listChangedFiles", cwd)),
      ),
    findMergeBase: (cwd, baseRef) => text("findMergeBase", cwd, { baseRef }),
    listRefs: sharedRefNames,
  });

  // Search's list in a tree that is never walked: the working copy's changes, from
  // `listChangedFiles` when the plugin has it (it skips `status`'s branch counts, which can take
  // seconds), or `status`; and with a revision from either and the commands for it, what the
  // branch's commits changed since it left the default branch.
  const listLocalChanges = Effect.fn("ManifestVcsDriver.listLocalChanges")(function* (cwd: string) {
    const root = yield* repositoryRoot(cwd).pipe(Effect.mapError(toCommandError("status", cwd)));
    const working = runner.has("listChangedFiles")
      ? yield* runner
          .runJson("listChangedFiles", VcsPluginListChangedFilesOutput, {
            cwd,
            values: { repositoryRoot: root },
            timeoutMs: PATCH_TIMEOUT_MS,
            maxOutputBytes: CHANGED_FILES_MAX_BYTES,
          })
          .pipe(
            Effect.mapError(toCommandError("listChangedFiles", cwd)),
            Effect.map((out) => ({
              revision: out.revision,
              paths: out.files.filter((file) => file.status !== "deleted").map((file) => file.path),
            })),
          )
      : yield* json("status", VcsPluginStatusOutput, cwd).pipe(
          Effect.map((out) => ({
            revision: out.revision,
            paths: (out.files ?? []).map((file) => file.path),
          })),
        );
    const paths = new Set(working.paths);
    const revision = working.revision;
    const local = { root, paths: [...paths], includesCommits: false };
    if (
      revision === undefined ||
      !runner.has("findMergeBase") ||
      !runner.has("listRevisionFiles") ||
      !runner.has("listRefs")
    )
      return local;
    const baseRef = pickDefaultBaseRef(yield* sharedRefNames(cwd));
    if (baseRef === null) return local;
    const refuse = (command: string, detail: string) =>
      new GitCommandError({ vcs: kind, operation: `${kind}.${command}`, command, cwd, detail });
    // A plugin CLI could read a value that starts with a dash as one of its options.
    if (baseRef.startsWith("-") || revision.startsWith("-"))
      return yield* refuse("listRevisionFiles", 'A branch or revision cannot start with "-".');
    const mergeBase = (yield* text("findMergeBase", cwd, { baseRef })).trim();
    if (mergeBase === "" || mergeBase.startsWith("-"))
      return yield* refuse("findMergeBase", `findMergeBase printed no revision for ${baseRef}.`);
    const listed = yield* runner
      .runJson("listRevisionFiles", VcsPluginListRevisionFilesOutput, {
        cwd,
        values: { repositoryRoot: root, fromRevision: mergeBase, toRevision: revision },
        timeoutMs: PATCH_TIMEOUT_MS,
        maxOutputBytes: CHANGED_FILES_MAX_BYTES,
      })
      .pipe(Effect.mapError(toCommandError("listRevisionFiles", cwd)));
    // What only a pull or a rebase brought is not the branch's work.
    for (const file of listed.files)
      if (file.status !== "deleted" && file.external !== true) paths.add(file.path);
    return { root, paths: [...paths], includesCommits: true };
  });

  const checkpoints = yield* makePluginCheckpoints({
    runner,
    strategies: checkpointStrategies(manifest),
    metadataFolders: [
      ...new Set(manifest.detect.markers.map((marker) => marker.split(/[/\\]/)[0]!)),
    ],
    repositoryMarkers: () => [...manifest.detect.markers, ...(input.installedMarkers?.() ?? [])],
    ...(input.locks === undefined ? {} : { nativeSnapshots: input.locks.native }),
    repositoryRoot,
  });

  const detectRepository: VcsDriver.VcsDriver["Service"]["detectRepository"] = Effect.fn(
    "ManifestVcsDriver.detectRepository",
  )(function* (cwd) {
    const found = yield* detect(cwd);
    if (found === null) return null;
    return {
      kind,
      rootPath: found.root,
      metadataPath: path.join(found.root, found.marker),
      freshness: {
        source: "live-local",
        observedAt: yield* DateTime.now,
        expiresAt: Option.none(),
      },
    } as const;
  });

  return VcsDriver.VcsDriver.of({
    workflow,
    ...(review && { review }),
    capabilities: {
      kind,
      supportsWorktrees: supportsWorktrees(manifest),
      supportsCommit: commands.commit !== undefined,
      supportsPush: commands.push !== undefined,
      // Older clients read this one flag as all three views; `reviewSources` lists each.
      supportsReviewDiff: pluginReviewSources(manifest).length === 3,
      supportsSparseCheckout: false,
      supportsBookmarks: false,
      supportsAtomicSnapshot: false,
      supportsPushDefaultRemote: false,
      ignoreClassifier: "git-compatible-fallback",
      supportsCreateBranch: commands.createBranch !== undefined,
      supportsPartialCommit: usesPlaceholder(commands.commit, "pathsFile"),
      supportsPull: commands.pull !== undefined,
      supportsFetchBase: commands.fetchBase !== undefined,
      // What it fetches shows only through listRefs.
      supportsFetchRefs: commands.fetchRefs !== undefined && commands.listRefs !== undefined,
      supportsForgetRefs:
        commands.fetchRefs !== undefined &&
        commands.listRefs !== undefined &&
        commands.forgetRefs !== undefined,
      reviewSources: pluginReviewSources(manifest),
      expandableReviewSources: pluginExpandableReviewSources(manifest),
    },
    execute: Effect.fn("ManifestVcsDriver.execute")(function* () {
      return yield* unsupported("execute", "Plugins run only their own commands.");
    }),
    checkpoints,
    detectRepository,
    isInsideWorkTree: Effect.fn("ManifestVcsDriver.isInsideWorkTree")(function* (cwd) {
      return (yield* detect(cwd)) !== null;
    }),
    listWorkspaceFiles: Effect.fn("ManifestVcsDriver.listWorkspaceFiles")(function* () {
      return yield* unsupported("listWorkspaceFiles", "Plugins do not list workspace files.");
    }),
    // Remotes only feed change-request hosts: a host plugin claims the repository by one.
    listRemotes: Effect.fn("ManifestVcsDriver.listRemotes")(function* (cwd) {
      // A plugin whose remotes cannot be read has no host, as one that lists none.
      const found = runner.has("listRemotes") ? yield* detect(cwd) : null;
      const marker =
        found === null
          ? Option.none()
          : yield* fs.stat(path.join(found.root, found.marker)).pipe(Effect.option);
      const read =
        found === null || Option.isNone(marker)
          ? Option.none()
          : yield* remotes
              .get(
                [
                  Option.getOrElse(marker.value.ino, () => ""),
                  Option.match(marker.value.birthtime, {
                    onNone: () => "",
                    onSome: (birthtime) => birthtime.getTime(),
                  }),
                  yield* real(found.root),
                ].join("\0"),
              )
              .pipe(Effect.option);
      const observedAt = Option.isSome(read) ? read.value.observedAt : yield* DateTime.now;
      return {
        remotes: (Option.isSome(read) ? read.value.listed.remotes : []).map((remote, index) => ({
          name: remote.name ?? (index === 0 ? "origin" : `remote-${index + 1}`),
          url: remote.url,
          pushUrl: Option.none(),
          isPrimary: index === 0,
        })),
        freshness: {
          source: "live-local" as const,
          observedAt,
          expiresAt: Option.isSome(read)
            ? Option.some(DateTime.addDuration(observedAt, REMOTES_TTL))
            : Option.none(),
        },
      };
    }),
    // Nothing counts as ignored: the plugin reports its own changes.
    filterIgnoredPaths: Effect.fn("ManifestVcsDriver.filterIgnoredPaths")(function* () {
      return yield* Effect.succeed([]);
    }),
    initRepository: Effect.fn("ManifestVcsDriver.initRepository")(function* () {
      return yield* unsupported("initRepository", "Plugins cannot create repositories.");
    }),
    listLocalChanges,
  });
});

/** As Git picks one: the name, or with a numbered suffix, unless a branch or one under it has it. */
function freeBranchName(requested: string, existing: ReadonlyArray<string>): string | null {
  const branches = new Set(existing.map((name) => name.toLowerCase()));
  const blocked = new Set(branches);
  for (const branch of branches) {
    const segments = branch.split("/");
    for (let index = 1; index < segments.length; index += 1)
      blocked.add(segments.slice(0, index).join("/"));
  }
  const segments = requested.split("/");
  const underBranch = segments.some(
    (_, index) => index > 0 && branches.has(segments.slice(0, index).join("/").toLowerCase()),
  );
  const desired = underBranch ? segments.join("-") : requested;
  if (!blocked.has(desired.toLowerCase())) return desired;
  for (let suffix = 1; suffix <= 100; suffix += 1) {
    const candidate = `${desired}-${suffix}`;
    if (!blocked.has(candidate.toLowerCase())) return candidate;
  }
  return null;
}

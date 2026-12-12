import {
  CheckpointId,
  CheckpointScopeId,
  type CommandId,
  GIT_VCS_KIND,
  isIntermediateCheckpointBaseline,
  latestProviderTurnForAttempt,
  type OrchestrationV2DomainEvent,
  pendingInteractionModeRunStatuses,
  type ProjectId,
  ProviderThreadId,
  repositoryRewindCheckpoint,
  ThreadId,
  VcsProcessExitError,
  VcsUnsupportedOperationError,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import { holdsRepository as holdsRepositoryBelow } from "../workspace/holdsRepository.ts";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import * as GitWorkflowService from "../git/GitWorkflowService.ts";
import { VcsPluginDrivers } from "../plugins/VcsPluginDrivers.ts";
import type * as ServerConfig from "../config.ts";
import type * as ServerSettings from "../serverSettings.ts";
import { makeIsManagedWorktreePath } from "../worktreesDirectory.ts";
import {
  restoreWorktreeProjectFolder,
  worktreeRootForProject,
} from "../workspace/worktreeProjectPath.ts";
import * as TaskFolders from "../workspace/TaskFolders.ts";
import {
  withExclusiveWorkspaceReservation,
  withWorkspaceLease,
} from "../workspace/workspaceLease.ts";
import {
  isCheckpointRestoreIsolated,
  SHARED_WORKSPACE_RESTORE_MESSAGE,
} from "./CheckpointRestoreSafety.ts";
import { CheckpointRestoreError, CheckpointServiceV2 } from "./CheckpointService.ts";
import { EventSinkV2 } from "./EventSink.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { ProjectionStoreV2 } from "./ProjectionStore.ts";
import { removeEmptyDirectory } from "../vcs/removeEmptyDirectory.ts";
import { GIT_INDEX_LOCKED_DETAIL } from "../vcs/VcsProcess.ts";
import * as ProjectStore from "./ProjectStore.ts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { ProviderSessionManagerV2 } from "./ProviderSessionManager.ts";
import { RuntimePolicyAboveCeilingError, RuntimePolicyV2 } from "./RuntimePolicy.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";

export const ROLLBACK_FAILED_MESSAGE =
  "The provider could not roll back this conversation. Try again; if it keeps failing, check the provider and server logs.";

export class CheckpointRollbackExecutionError extends Schema.TaggedError<CheckpointRollbackExecutionError>()(
  "CheckpointRollbackExecutionError",
  {
    reason: Schema.Literals([
      "rollback-target-invalid",
      "active-provider-changed",
      "provider-turn-unavailable",
      "unexpected-failure",
      "shared-workspace",
      "worktree-has-files",
      "worktree-recreate-failed",
    ]),
    threadId: ThreadId,
    providerThreadId: ProviderThreadId,
    checkpointId: CheckpointId,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    switch (this.reason) {
      case "rollback-target-invalid":
        return `Rollback target ${this.checkpointId} for provider thread ${this.providerThreadId} on thread ${this.threadId} is incomplete or invalid.`;
      case "active-provider-changed":
        return `Active provider changed before rollback target ${this.checkpointId} could execute on thread ${this.threadId}.`;
      case "provider-turn-unavailable":
        return `Provider turn for rollback target ${this.checkpointId} is unavailable on provider thread ${this.providerThreadId}.`;
      case "shared-workspace":
        return SHARED_WORKSPACE_RESTORE_MESSAGE;
      case "worktree-has-files":
        return "Move the remaining files out of the worktree before restoring this project folder.";
      case "worktree-recreate-failed":
        return "The thread's worktree is gone and could not be recreated on its branch, so nothing was rolled back. The server log has the reason.";
      case "unexpected-failure":
        return ROLLBACK_FAILED_MESSAGE;
    }
  }
}

const isCheckpointRollbackExecutionError = Schema.is(CheckpointRollbackExecutionError);
const isVcsProcessExitError = Schema.is(VcsProcessExitError);
const isVcsUnsupportedOperationError = Schema.is(VcsUnsupportedOperationError);
const isCheckpointRestoreError = Schema.is(CheckpointRestoreError);
const isRuntimePolicyAboveCeilingError = Schema.is(RuntimePolicyAboveCeilingError);

/**
 * The message clients see when a rollback fails. Only a held Git index lock
 * and a refused restore get their own explanation; other reasons carry
 * internal ids or raw Git output, so they fall back to the generic message.
 */
export function rollbackFailureClientMessage(error: CheckpointRollbackExecutionError): string {
  if (error.reason === "worktree-has-files" || error.reason === "worktree-recreate-failed")
    return error.message;
  if (isRuntimePolicyAboveCeilingError(error.cause)) return error.cause.message;
  const restoreCause = isCheckpointRestoreError(error.cause) ? error.cause.cause : undefined;
  // Atelier fork: a refused restore says why, such as a VCS plugin's revision move too large.
  if (isVcsUnsupportedOperationError(restoreCause)) return restoreCause.detail;
  return isVcsProcessExitError(restoreCause) && restoreCause.detail === GIT_INDEX_LOCKED_DETAIL
    ? GIT_INDEX_LOCKED_DETAIL
    : ROLLBACK_FAILED_MESSAGE;
}

export interface CheckpointRollbackServiceV2Shape {
  readonly execute: (input: {
    readonly threadId: ThreadId;
    readonly providerThreadId: ProviderThreadId;
    readonly checkpointId: CheckpointId;
    readonly scopeId: CheckpointScopeId;
    readonly restoreFiles?: boolean;
    /** The rewind command: names the request when repositories are reported as left unrestored. */
    readonly requestId?: CommandId;
  }) => Effect.Effect<void, CheckpointRollbackExecutionError>;
}

export class CheckpointRollbackServiceV2 extends Context.Service<
  CheckpointRollbackServiceV2,
  CheckpointRollbackServiceV2Shape
>()("t3/orchestration-v2/CheckpointRollbackService/CheckpointRollbackServiceV2") {}

export const layer: Layer.Layer<
  CheckpointRollbackServiceV2,
  never,
  | CheckpointServiceV2
  | GitWorkflowService.GitWorkflowService
  | EventSinkV2
  | IdAllocator.IdAllocatorV2
  | ProjectionStoreV2
  | ProviderSessionManagerV2
  | RuntimePolicyV2
  | FileSystem.FileSystem
  | Path.Path
  | ProjectStore.ProjectStoreV2
  | ServerConfig.ServerConfig
  | ServerSettings.ServerSettingsService
  | TaskFolders.TaskFolders
  | ThreadCommandExecutor.ThreadCommandExecutor
> = Layer.effect(
  CheckpointRollbackServiceV2,
  Effect.gen(function* () {
    const checkpoints = yield* CheckpointServiceV2;
    const gitWorkflow = yield* GitWorkflowService.GitWorkflowService;
    const eventSink = yield* EventSinkV2;
    const ids = yield* IdAllocator.IdAllocatorV2;
    const projections = yield* ProjectionStoreV2;
    const sessions = yield* ProviderSessionManagerV2;
    const runtimePolicy = yield* RuntimePolicyV2;
    const fileSystem = yield* FileSystem.FileSystem;
    const projects = yield* ProjectStore.ProjectStoreV2;
    const path = yield* Path.Path;
    const taskFolders = yield* TaskFolders.TaskFolders;
    const threadCommands = yield* ThreadCommandExecutor.ThreadCommandExecutor;
    const isManagedWorktreePath = yield* makeIsManagedWorktreePath;
    const plugins = Option.getOrUndefined(yield* Effect.serviceOption(VcsPluginDrivers));
    const rootMarkers = () => plugins?.installedMarkers() ?? [];
    // A VCS plugin's checkout carries its marker where a Git checkout carries `.git`, even
    // while that plugin is off: its folder is never a leftover to set aside.
    const hasPluginMarker = Effect.fnUntraced(function* (folder: string) {
      for (const marker of plugins?.installedMarkers() ?? []) {
        if (yield* fileSystem.exists(path.join(folder, marker))) return true;
      }
      return false;
    });
    const hasCheckout = Effect.fnUntraced(function* (folder: string) {
      for (const marker of [".git", ...(plugins?.installedMarkers() ?? [])]) {
        if (yield* fileSystem.exists(path.join(folder, marker))) return true;
      }
      return false;
    });
    // Atelier fork: whether a folder's VCS was detected as a plugin's. One that cannot be told,
    // from a failed or empty detection, is not: it keeps upstream's Git order. Asked only where a
    // plugin is installed, so a server with Git alone takes upstream's path without a lookup.
    const isPluginFolder = (cwd: string) =>
      rootMarkers().length === 0
        ? Effect.succeed(false)
        : gitWorkflow.vcsKind(cwd).pipe(
            Effect.map((kind) => kind !== null && kind !== GIT_VCS_KIND),
            Effect.orElseSucceed(() => false),
          );

    const checkoutRoot = (thread: { projectId: ProjectId }, folder: string) =>
      worktreeRootForProject(
        fileSystem,
        path,
        folder,
        projects.get(thread.projectId, { includeDeleted: true }).pipe(
          Effect.map((project) => Option.getOrUndefined(project)?.workspaceRoot),
          Effect.orElseSucceed(() => undefined),
        ),
        isManagedWorktreePath,
        rootMarkers(),
      );

    // Merges `from` into `to` by renaming; an entry `to` already has stays as it is there.
    const moveMissingEntries = Effect.fn("orchestrationV2.checkpointRollback.moveMissingEntries")(
      function* (from: string, to: string) {
        const pending = [{ from, to }];
        for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
          for (const name of yield* fileSystem.readDirectory(next.from)) {
            const source = path.join(next.from, name);
            const target = path.join(next.to, name);
            if (!(yield* fileSystem.exists(target))) {
              yield* fileSystem.rename(source, target);
            } else if (
              (yield* fileSystem.lstat(source)).type === "Directory" &&
              (yield* fileSystem.lstat(target)).type === "Directory"
            ) {
              pending.push({ from: source, to: target });
            }
          }
        }
      },
    );

    const execute = Effect.fn("orchestrationV2.checkpointRollback.execute")(function* (input: {
      readonly threadId: ThreadId;
      readonly providerThreadId: ProviderThreadId;
      readonly checkpointId: CheckpointId;
      readonly scopeId: CheckpointScopeId;
      readonly restoreFiles?: boolean;
      readonly requestId?: CommandId;
    }) {
      // A leftover folder set aside for a new checkout, kept until the session opens: the
      // provider can still change (reconcile) until then, and any failure puts the folder back.
      let setAside:
        | { readonly worktreePath: string; readonly aside: string; readonly recreated: boolean }
        | undefined;
      yield* Effect.addFinalizer(() => {
        if (setAside === undefined) return Effect.void;
        const { worktreePath, aside, recreated } = setAside;
        const keptBoth = Effect.logWarning("Edit from here kept the folder it set aside", {
          worktreePath,
          setAside: path.join(aside, "folder"),
        });
        return Effect.gen(function* () {
          // Atelier fork: a VCS plugin's checkout made in the folder's place is never deleted as
          // files, since it can be a mounted monorepo. It stays, and so does the folder set aside.
          if (yield* hasPluginMarker(worktreePath)) return yield* keptBoth;
          // Atelier fork: only the Git checkout this rewind made is deleted as files. Where making
          // it failed, in any VCS, only an empty folder makes way: files that appeared there
          // meanwhile, which the checkout refused, are not deleted.
          if (recreated && (yield* fileSystem.exists(path.join(worktreePath, ".git"))))
            yield* fileSystem.remove(worktreePath, { recursive: true, force: true });
          else if (
            (yield* fileSystem.exists(worktreePath)) &&
            !(yield* removeEmptyDirectory(worktreePath))
          )
            return yield* keptBoth;
          yield* fileSystem.rename(path.join(aside, "folder"), worktreePath);
          yield* fileSystem.remove(aside, { recursive: true, force: true });
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("Edit from here left a worktree folder set aside", {
              worktreePath,
              setAside: path.join(aside, "folder"),
              cause,
            }),
          ),
        );
      });
      const context = yield* projections.getCheckpointRollbackContext(input.threadId, input);
      if (context.thread.deletedAt !== null) return;
      if (context.hasActiveRun === true) {
        return yield* new CheckpointRollbackExecutionError({
          reason: "rollback-target-invalid",
          threadId: input.threadId,
          providerThreadId: input.providerThreadId,
          checkpointId: input.checkpointId,
        });
      }
      const { providerThread, checkpoint, scope, targetAttempt, runsToRollback, staleCheckpoints } =
        context;
      const restoreFiles = input.restoreFiles !== false;
      const { worktreePath: folder, branch } = context.thread;
      const taskFolder = folder === null ? null : yield* taskFolders.find(folder);
      const worktreePath =
        folder === null || taskFolder !== null
          ? folder
          : yield* checkoutRoot(context.thread, folder);
      // A linked project folder is not a repository: it has no snapshot, by design.
      const linkedProjectFolder = taskFolder !== null && !taskFolder.projectIsWorktree;
      const invalidTarget = () =>
        new CheckpointRollbackExecutionError({
          reason: "rollback-target-invalid",
          threadId: input.threadId,
          providerThreadId: input.providerThreadId,
          checkpointId: input.checkpointId,
        });
      if (
        providerThread === undefined ||
        providerThread.providerSessionId === null ||
        checkpoint === undefined ||
        scope === undefined ||
        // A repository's checkpoints follow the thread's; they are not a place to rewind to.
        typeof scope.repositoryPath === "string" ||
        checkpoint.scopeId !== scope.id ||
        // Missing or failed snapshots support conversation rewind; missing ones also restoring a
        // task folder's repositories.
        (checkpoint.status !== "ready" &&
          !(checkpoint.status === "error" && !restoreFiles) &&
          !(checkpoint.status === "missing" && (!restoreFiles || linkedProjectFolder)))
      ) {
        return yield* invalidTarget();
      }
      if (
        providerThread.id !== context.thread.activeProviderThreadId ||
        providerThread.providerInstanceId !== context.thread.modelSelection.instanceId
      ) {
        return yield* new CheckpointRollbackExecutionError({
          reason: "active-provider-changed",
          threadId: input.threadId,
          providerThreadId: input.providerThreadId,
          checkpointId: input.checkpointId,
        });
      }

      const intermediateBaseline = isIntermediateCheckpointBaseline(checkpoint);
      const rewindHandoff = context.rewindHandoff;
      if (intermediateBaseline && (restoreFiles || rewindHandoff?.delivery?.status !== "inline")) {
        return yield* invalidTarget();
      }
      const targetOrdinal = checkpoint.appRunOrdinal ?? checkpoint.ordinalWithinScope;
      let rollbackTarget: ProviderAdapter.ProviderAdapterV2RollbackTarget;
      if (targetOrdinal === 0 || intermediateBaseline) {
        rollbackTarget = {
          type: "thread_start",
          checkpointId: checkpoint.id,
          appRunOrdinal: 0,
        };
      } else {
        const targetTurn =
          latestProviderTurnForAttempt(context.providerTurns, targetAttempt?.id) ??
          context.providerTurns.find((turn) => turn.id === targetAttempt?.providerTurnId);
        if (
          targetAttempt === undefined ||
          targetTurn === undefined ||
          targetTurn.providerThreadId !== providerThread.id
        ) {
          return yield* new CheckpointRollbackExecutionError({
            reason: "provider-turn-unavailable",
            threadId: input.threadId,
            providerThreadId: input.providerThreadId,
            checkpointId: input.checkpointId,
          });
        }
        const { attempt } = yield* projections.getProviderControlContext(input.threadId, {
          providerThreadId: providerThread.id,
          providerTurnId: targetTurn.id,
          attemptId: targetAttempt.id,
        });
        const message =
          attempt === undefined
            ? undefined
            : yield* projections.getRunMessage(input.threadId, attempt.runId);
        rollbackTarget = {
          type: "provider_turn",
          checkpointId: checkpoint.id,
          appRunOrdinal: targetOrdinal,
          providerTurn: targetTurn,
          ...(message === undefined ? {} : { message }),
        };
      }

      const isolated = (replacedCheckoutRoot?: string) =>
        isCheckpointRestoreIsolated(
          context.thread,
          scope,
          taskFolder,
          {
            fileSystem,
            projections,
            projects,
            path,
          },
          replacedCheckoutRoot,
        );
      const recreateFailed = (cause: unknown) =>
        new CheckpointRollbackExecutionError({
          reason: "worktree-recreate-failed",
          threadId: input.threadId,
          providerThreadId: input.providerThreadId,
          checkpointId: input.checkpointId,
          cause,
        });
      const sharedWorkspace = () =>
        new CheckpointRollbackExecutionError({
          reason: "shared-workspace",
          threadId: input.threadId,
          providerThreadId: input.providerThreadId,
          checkpointId: input.checkpointId,
        });

      const expectedDriver = providerThread.nativeThreadRef?.driver ?? providerThread.driver;
      // Recreating a checkout renames and removes files, so a provider that cannot open
      // this thread (a retired adapter, or its instance id now another driver's) stops first.
      const ensureProviderCanOpen = sessions.checkCompatible({
        providerSessionId: providerThread.providerSessionId,
        instanceId: context.thread.modelSelection.instanceId,
        expectedDriver,
      });

      // Atelier fork: a plugin's shadow checkpoints are keyed by path, so another checkout of the
      // same VCS put there since would pass for the thread's. Only the project's own checkout, or
      // one its VCS lists, is restored into, whether or not the thread has a branch.
      if (
        taskFolder === null &&
        worktreePath != null &&
        restoreFiles &&
        (yield* fileSystem.exists(worktreePath)) &&
        (yield* hasPluginMarker(worktreePath))
      ) {
        const project = yield* projects.get(context.thread.projectId);
        const real = (target: string) =>
          fileSystem.realPath(target).pipe(Effect.orElseSucceed(() => path.resolve(target)));
        const own = yield* real(worktreePath);
        let owned = false;
        if (Option.isSome(project)) {
          const root = project.value.workspaceRoot;
          const repositoryRoot = yield* gitWorkflow
            .repositoryRoot(root)
            .pipe(Effect.orElseSucceed(() => null));
          const listed = yield* gitWorkflow
            .listWorktrees(root)
            .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
          for (const entry of [
            root,
            ...(repositoryRoot === null ? [] : [repositoryRoot]),
            ...listed,
          ])
            if ((yield* real(entry)) === own) owned = true;
        }
        if (!owned)
          return yield* new CheckpointRollbackExecutionError({
            reason: "worktree-has-files",
            threadId: input.threadId,
            providerThreadId: input.providerThreadId,
            checkpointId: input.checkpointId,
          });
      }
      if (taskFolder !== null && branch != null) {
        yield* ensureProviderCanOpen;
        // Cleanup can remove any of the folder's checkouts; the linked project folder has none.
        // A conversation-only rewind needs no files, so a sibling checkout that cannot be
        // confirmed, such as one whose plugin is off, does not stop it.
        yield* taskFolders
          .restore({
            taskFolder,
            branch,
            projectCommands: TaskFolders.projectCommandsForLink(context.thread.linkOrigin),
            recreate: (checkout) =>
              gitWorkflow.pruneWorktrees({ cwd: checkout.repositoryPath }).pipe(
                Effect.andThen(
                  gitWorkflow.createWorktree(
                    { cwd: checkout.repositoryPath, refName: branch, path: checkout.worktreePath },
                    // The restore that follows needs index.lock.
                    { refreshIndexBeforeReturning: true },
                  ),
                ),
                Effect.mapError(recreateFailed),
              ),
          })
          .pipe(
            Effect.catch((cause) =>
              restoreFiles
                ? Effect.fail(cause)
                : Effect.logWarning(
                    "A conversation-only rewind left a task folder checkout as is",
                    {
                      cause,
                    },
                  ),
            ),
          );
      } else if (worktreePath != null && branch != null) {
        // Recreated only where the server would have made it, as turn start does.
        // A failed removal can leave the folder without its checkout; only a file restore replaces it.
        const leftover =
          restoreFiles &&
          (yield* fileSystem.exists(worktreePath)) &&
          !(yield* hasCheckout(worktreePath));
        if (
          (leftover || !(yield* fileSystem.exists(worktreePath))) &&
          (yield* isManagedWorktreePath(worktreePath))
        ) {
          yield* ensureProviderCanOpen;
          const project = yield* projects.get(context.thread.projectId);
          if (Option.isSome(project)) {
            const recreate = gitWorkflow
              .pruneWorktrees({ cwd: project.value.workspaceRoot })
              .pipe(
                Effect.andThen(
                  gitWorkflow.createWorktree(
                    { cwd: project.value.workspaceRoot, refName: branch, path: worktreePath },
                    { refreshIndexBeforeReturning: true },
                  ),
                ),
                Effect.mapError(recreateFailed),
              );
            const nested = folder !== null && path.relative(worktreePath, folder) !== "";
            if (leftover && !(yield* isolated(worktreePath))) return yield* sharedWorkspace();
            if (leftover && nested && (yield* fileSystem.readDirectory(worktreePath)).length > 0) {
              return yield* new CheckpointRollbackExecutionError({
                reason: "worktree-has-files",
                threadId: input.threadId,
                providerThreadId: input.providerThreadId,
                checkpointId: input.checkpointId,
              });
            }
            if (leftover && !nested) {
              const replaced = yield* Effect.uninterruptible(
                Effect.gen(function* () {
                  const aside = yield* fileSystem.makeTempDirectory({
                    directory: path.dirname(worktreePath),
                    prefix: ".t3-replaced-",
                  });
                  yield* fileSystem.rename(worktreePath, path.join(aside, "folder"));
                  return (setAside = { worktreePath, aside, recreated: false });
                }),
              );
              yield* recreate;
              setAside = { ...replaced, recreated: true };
            } else {
              yield* recreate;
            }
          }
        }
      }

      if (restoreFiles && !(yield* isolated())) return yield* sharedWorkspace();

      if (
        restoreFiles &&
        folder !== null &&
        worktreePath !== null &&
        worktreePath !== folder &&
        (yield* hasCheckout(worktreePath))
      ) {
        yield* restoreWorktreeProjectFolder(fileSystem, path, worktreePath, folder).pipe(
          Effect.mapError(recreateFailed),
        );
      }

      // Before the provider conversation changes: a rewind with nothing to restore is refused.
      const readable =
        restoreFiles && taskFolder !== null
          ? yield* checkpoints.repositoryScopesIfReadable({
              rootScope: scope,
              projectId: context.thread.projectId,
              worktreePath: folder,
            })
          : [];
      // Unknown repositories are not "none": the rewind would leave their changes unmentioned.
      if (readable === null) {
        return yield* new CheckpointRollbackExecutionError({
          reason: "unexpected-failure",
          threadId: input.threadId,
          providerThreadId: input.providerThreadId,
          checkpointId: input.checkpointId,
          cause: new Error("The thread's repositories could not be read."),
        });
      }
      const repositories = readable;
      const recorded =
        repositories.length === 0
          ? []
          : (yield* projections.getCheckpointContext(input.threadId)).checkpoints;
      const repositoryTargets = repositories.flatMap((repository) => {
        const target = repositoryRewindCheckpoint(
          recorded.filter((candidate) => candidate.scopeId === repository.id),
          targetOrdinal,
        );
        return target === null ? [] : [{ scope: repository, checkpoint: target }];
      });
      // Changed by a discarded run, with no snapshot of how it was before: left as it is.
      const unrestorable = repositories.filter(
        (repository) =>
          !repositoryTargets.some((target) => target.scope.id === repository.id) &&
          recorded.some(
            (candidate) =>
              candidate.scopeId === repository.id &&
              candidate.ordinalWithinScope > targetOrdinal &&
              (candidate.status === "ready" || candidate.runId !== null),
          ),
      );
      if (unrestorable.length > 0) {
        yield* Effect.logWarning("Edit from here cannot restore repositories without a snapshot", {
          threadId: input.threadId,
          repositories: unrestorable.map((repository) => repository.cwd),
        });
      }
      const restoreTargets = [
        ...(checkpoint.status === "ready" ? [{ scope, checkpoint }] : []),
        ...repositoryTargets,
      ];
      if (restoreFiles && restoreTargets.length === 0) return yield* invalidTarget();
      // The provider's conversation is rewound first; a snapshot gone since capture stops it here.
      if (restoreFiles)
        yield* checkpoints.ensureRestorable({
          targets: restoreTargets,
          scopes: [scope, ...repositories],
        });

      const modelSelection = context.thread.modelSelection;
      const resolvedRuntimePolicy = yield* runtimePolicy.resolve({
        thread: context.thread,
        modelSelection,
      });
      const existingSession = context.providerSession;
      const session = yield* sessions.open({
        threadId: input.threadId,
        providerSessionId: providerThread.providerSessionId,
        modelSelection,
        runtimePolicy: resolvedRuntimePolicy,
        expectedDriver,
        ...(existingSession === undefined ? {} : { resumeFromSession: existingSession }),
        ...(providerThread.nativeThreadRef?.nativeId == null
          ? {}
          : { initialNativeThreadId: providerThread.nativeThreadRef.nativeId }),
        ...(providerThread.nativeMetadata?.itemIdentityVersion === undefined
          ? {}
          : {
              initialProviderItemIdentityVersion: providerThread.nativeMetadata.itemIdentityVersion,
            }),
      });
      if (setAside !== undefined) {
        const { aside } = setAside;
        const recreated = setAside.worktreePath;
        setAside = undefined;
        const asideFolder = path.join(aside, "folder");
        // Atelier fork: a repository or a mount inside, which no checkpoint saved, stays set
        // aside. The walk stops at the first one, so a mount is neither read through, moved nor
        // deleted with the folder.
        const scan = holdsRepositoryBelow(fileSystem, path, asideFolder, [
          ".git",
          ...rootMarkers(),
        ]);
        const holdsRepository = yield* scan;
        // The restore below resets tracked and untracked files, so ignored ones such as
        // .env.local survive as in any file rewind; a failed move keeps the set-aside copy.
        const moved =
          !holdsRepository &&
          (yield* moveMissingEntries(asideFolder, recreated).pipe(
            Effect.as(true),
            Effect.catchCause((cause) =>
              Effect.logWarning("Edit from here left a worktree folder set aside", {
                worktreePath,
                setAside: asideFolder,
                cause,
              }).pipe(Effect.as(false)),
            ),
          ));
        // Atelier fork: what the move left is deleted only once the whole rewind is done, so a
        // checkpoint found unrestorable later does not cost the files left there. Scanned again
        // right before: a process still inside the folder can make a repository there meanwhile.
        yield* Effect.addFinalizer((exit) =>
          Effect.gen(function* () {
            if (Exit.isSuccess(exit) && moved && !(yield* scan)) {
              yield* fileSystem.remove(aside, { recursive: true, force: true });
              return;
            }
            yield* Effect.logWarning("Edit from here kept the folder it set aside", {
              worktreePath,
              setAside: asideFolder,
            });
          }).pipe(Effect.ignore),
        );
      }

      // Rolled-back turns remain in audit history but no longer exist in the provider conversation.
      const rolledBackAttemptIds = new Set(context.rolledBackAttemptIds);
      const providerThreadTurns = context.providerTurns.filter(
        (turn) =>
          turn.providerThreadId === providerThread.id &&
          (turn.runAttemptId === null || !rolledBackAttemptIds.has(turn.runAttemptId)),
      );

      // A first prompt stopped before the provider started left no native conversation to rewind.
      const providerNeverStarted =
        providerThread.nativeThreadRef?.nativeId == null && providerThreadTurns.length === 0;
      // Atelier fork: a VCS plugin's folder is saved before the conversation changes; one that
      // cannot be saved, such as when its strategies fail, stops the rewind here. A Git folder is
      // saved by the restore itself, after the provider's rewind, as upstream does.
      const savedFirst = restoreFiles
        ? yield* Effect.filter(restoreTargets, (target) => isPluginFolder(target.scope.cwd))
        : [];
      const saved =
        savedFirst.length === 0
          ? null
          : yield* checkpoints.saveBeforeRestore({
              targets: savedFirst,
              scopes: [scope, ...repositories],
            });
      const snapshot =
        runsToRollback.length === 0 || providerNeverStarted
          ? { providerThread }
          : yield* session
              .rollbackThread({
                providerThread,
                target: rollbackTarget,
                providerThreadTurns,
                // Atelier fork: Codex loads an unloaded Plan thread under Plan's restrictions.
                runtimePolicy: resolvedRuntimePolicy,
              })
              .pipe(Effect.onError(() => saved?.discard ?? Effect.void));
      if (restoreFiles) {
        yield* checkpoints
          .restore({ targets: restoreTargets, scopes: [scope, ...repositories] })
          .pipe(Effect.onError(() => saved?.discard ?? Effect.void));
      }
      // Lock against full-row thread writes that could restore the old native session after rollback.
      yield* threadCommands.withLock(
        input.threadId,
        Effect.gen(function* () {
          const now = yield* DateTime.now;
          const makeEvent = <Event extends OrchestrationV2DomainEvent>(event: Omit<Event, "id">) =>
            Effect.map(
              ids.allocate.event({ threadId: event.threadId }),
              (id) =>
                ({
                  ...event,
                  id,
                }) as Event,
            );
          const events: Array<OrchestrationV2DomainEvent> = [];
          const reopenedImplementation = context.planChanges?.some(
            (plan) =>
              plan.kind === "proposed_plan" &&
              plan.status === "active" &&
              runsToRollback.some((run) => run.id === plan.lastRevertedImplementationRunId),
          );
          const reportUnrestored = input.requestId !== undefined && unrestorable.length > 0;
          let thread =
            reopenedImplementation || reportUnrestored
              ? yield* projections.getThread(input.threadId)
              : context.thread;
          if (
            reopenedImplementation &&
            thread.interactionMode !== "plan" &&
            !(yield* projections.getThreadRecords(thread.id, ["runs"], {
              runStatuses: pendingInteractionModeRunStatuses,
            })).runs.length
          ) {
            thread = { ...thread, interactionMode: "plan", updatedAt: now };
            events.push(
              yield* makeEvent({
                type: "thread.interaction-mode-updated",
                threadId: input.threadId,
                providerInstanceId: thread.providerInstanceId,
                occurredAt: now,
                payload: thread,
              }),
            );
          }
          // Report unrestored repositories before the rolled-back runs reach the client.
          if (reportUnrestored) {
            events.push(
              yield* makeEvent({
                type: "thread.metadata-updated",
                threadId: input.threadId,
                providerInstanceId: thread.providerInstanceId,
                occurredAt: now,
                payload: {
                  ...thread,
                  rollbackUnrestored: {
                    requestId: input.requestId,
                    repositories: unrestorable.map(
                      (repository) => repository.label ?? path.basename(repository.cwd),
                    ),
                  },
                  updatedAt: now,
                },
              }),
            );
          }
          events.push(
            yield* makeEvent({
              type: "provider-thread.updated",
              threadId: input.threadId,
              driver: providerThread.driver,
              providerInstanceId: providerThread.providerInstanceId,
              occurredAt: now,
              payload: {
                ...snapshot.providerThread,
                // Usage measured before the rewind counts discarded turns; the kept turns' reports remain.
                contextUsage: null,
                ...(intermediateBaseline
                  ? { firstRunOrdinal: providerThread.firstRunOrdinal }
                  : {}),
                lastRunOrdinal: targetOrdinal === 0 ? null : targetOrdinal,
                updatedAt: now,
              },
            }),
          );
          for (const plan of context.planChanges ?? []) {
            events.push(
              yield* makeEvent({
                type: "plan.updated",
                threadId: input.threadId,
                ...(plan.runId ? { runId: plan.runId } : {}),
                nodeId: plan.nodeId,
                occurredAt: now,
                payload: plan,
              }),
            );
          }
          const handoffsToClear = [
            ...(rewindHandoff === undefined ? [] : [rewindHandoff]),
            ...(context.discardedInlineHandoffs ?? []).filter(
              (candidate) => candidate.id !== rewindHandoff?.id,
            ),
          ];
          for (const discarded of handoffsToClear) {
            // Inline history was part of the discarded prompt, even if the native session kept its id.
            const { delivery: _discarded, ...handoff } = discarded;
            events.push(
              yield* makeEvent({
                type: "context-handoff.updated",
                threadId: input.threadId,
                providerInstanceId: providerThread.providerInstanceId,
                occurredAt: now,
                payload: {
                  ...handoff,
                  toProviderThreadId: snapshot.providerThread.id,
                  updatedAt: now,
                },
              }),
            );
          }
          for (const staleCheckpoint of staleCheckpoints) {
            events.push(
              yield* makeEvent({
                type: "checkpoint.captured",
                threadId: input.threadId,
                ...(staleCheckpoint.runId === null ? {} : { runId: staleCheckpoint.runId }),
                nodeId: staleCheckpoint.nodeId,
                providerInstanceId: providerThread.providerInstanceId,
                occurredAt: now,
                payload: { ...staleCheckpoint, status: "stale" },
              }),
            );
          }
          // Every reader skips superseded plans, so the discarded turn's tasks and plan stop showing.
          for (const plan of context.discardedPlans ?? []) {
            events.push(
              yield* makeEvent({
                type: "plan.updated",
                threadId: input.threadId,
                ...(plan.runId === null ? {} : { runId: plan.runId }),
                nodeId: plan.nodeId,
                providerInstanceId: providerThread.providerInstanceId,
                occurredAt: now,
                payload: { ...plan, status: "superseded" },
              }),
            );
          }
          for (const run of runsToRollback) {
            const rootNode = context.rootNodes.find((candidate) => candidate.id === run.rootNodeId);
            events.push(
              yield* makeEvent({
                type: "run.updated",
                threadId: input.threadId,
                runId: run.id,
                ...(rootNode === undefined ? {} : { nodeId: rootNode.id }),
                providerInstanceId: run.providerInstanceId,
                occurredAt: now,
                payload: { ...run, status: "rolled_back", completedAt: now },
              }),
            );
            if (rootNode !== undefined) {
              events.push(
                yield* makeEvent({
                  type: "node.updated",
                  threadId: input.threadId,
                  runId: run.id,
                  nodeId: rootNode.id,
                  providerInstanceId: run.providerInstanceId,
                  occurredAt: now,
                  payload: { ...rootNode, status: "rolled_back", completedAt: now },
                }),
              );
            }
          }
          yield* eventSink.write({ events });
        }),
      );

      // After the rewind commits: these wait on the folder's lock, which a turn-end capture can
      // hold until its Git timeout. Still before this effect ends, so the next turn's baseline
      // is taken after them.
      const staleScopeCheckpoints = staleCheckpoints.filter((stale) => stale.scopeId === scope.id);
      if (staleScopeCheckpoints.length > 0) {
        yield* checkpoints.deleteStaleRefs({ scope, checkpoints: staleScopeCheckpoints }).pipe(
          Effect.catch((cause) =>
            Effect.logWarning("Edit from here kept stale checkpoint refs", {
              threadId: input.threadId,
              cause,
            }),
          ),
        );
      }
      yield* checkpoints.discardRepositorySnapshots({
        rootScope: scope,
        thread: context.thread,
        ordinals: runsToRollback.map((run) => run.ordinal),
      });
    }, Effect.scoped);

    return CheckpointRollbackServiceV2.of({
      // The inner execute owns the rollback span; this wrapper selects the workspace lease.
      execute: Effect.fnUntraced(
        function* (input) {
          // Storage cleanup removes worktrees under the same lease.
          const thread = yield* projections.getThread(input.threadId);
          if (thread.worktreePath === null) return yield* execute(input);
          const worktreePath = yield* checkoutRoot(thread, thread.worktreePath);
          const rollback = withWorkspaceLease(worktreePath, execute(input));
          // Shared-workspace restores are rejected and conversation-only rewinds
          // touch no files; reserving for them would stall turn starts on the
          // slow provider rollback for nothing.
          yield* input.restoreFiles === false
            ? rollback
            : withExclusiveWorkspaceReservation(fileSystem, path, worktreePath, rollback);
        },
        (effect, input) =>
          effect.pipe(
            Effect.mapError((cause) =>
              isCheckpointRollbackExecutionError(cause)
                ? cause
                : new CheckpointRollbackExecutionError({
                    reason: "unexpected-failure",
                    threadId: input.threadId,
                    providerThreadId: input.providerThreadId,
                    checkpointId: input.checkpointId,
                    cause,
                  }),
            ),
          ),
      ),
    });
  }),
);

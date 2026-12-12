import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import {
  GIT_VCS_KIND,
  GitManagerError,
  VcsUnsupportedOperationError,
  type VcsWorkflowCommandError,
  GitCommandError,
  type VcsSwitchRefInput,
  type VcsSwitchRefResult,
  type VcsCreateRefInput,
  type VcsCreateRefResult,
  type VcsCreateWorktreeInput,
  type VcsCreateWorktreeResult,
  type VcsFetchRefsInput,
  type VcsRefPickedInput,
  type VcsListRefsResult,
  type GitManagerServiceError,
  type VcsError,
  type GitPreparePullRequestThreadInput,
  type GitPreparePullRequestThreadResult,
  type GitPullRequestRefInput,
  type VcsPullResult,
  type GitResolvePullRequestResult,
  type GitRunStackedActionInput,
  type GitRunStackedActionResult,
  type VcsStatusInput,
  type VcsStatusLocalResult,
  type VcsStatusRemoteResult,
  type VcsStatusResult,
  VcsDriverKind,
} from "@t3tools/contracts";

import { trimAsciiWhitespace } from "@t3tools/contracts";
import {
  resolveAutoFeatureBranchName,
  sanitizeFeatureBranchName,
  toLocalStatusPart,
  toRemoteStatusPart,
} from "@t3tools/shared/git";
import { makePluginBackgroundFetch } from "../plugins/pluginBackgroundFetch.ts";
import { makePluginStatusReads, type PluginStatusRequest } from "../plugins/pluginStatusReads.ts";
import { type ForgetGroup, PluginRefBatches } from "../plugins/PluginRefBatches.ts";
import {
  pluginMarksBeforeGit,
  VcsPluginDrivers,
  withoutFirmlink,
} from "../plugins/VcsPluginDrivers.ts";
import type {
  ListRefsRequest,
  RemoveWorktreeRequest,
  VcsWorkflowOps,
  WorktreeRef,
} from "../vcs/VcsDriver.ts";
import { VcsAutomaticFetchInterval } from "../vcs/VcsAutomaticFetchInterval.ts";
import * as GitManager from "./GitManager.ts";
import * as ProjectSetupScriptRunner from "../project/ProjectSetupScriptRunner.ts";
import { PluginChangeRequests } from "../plugins/PluginChangeRequests.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import { makeListWorktrees } from "../vcs/listWorktrees.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import { withGitCheckoutLease } from "../workspace/workspaceLease.ts";
import { relativeProjectFolder, worktreeProjectFolder } from "../workspace/worktreeProjectPath.ts";

export class GitWorkflowService extends Context.Service<
  GitWorkflowService,
  {
    readonly repositoryRoot: (cwd: string) => Effect.Effect<string | null, GitManagerServiceError>;
    readonly hasCommit: (input: {
      readonly cwd: string;
      readonly refName: string;
    }) => Effect.Effect<boolean, VcsWorkflowCommandError>;
    readonly hasRefNamed: (input: {
      readonly cwd: string;
      readonly refName: string;
    }) => Effect.Effect<boolean, VcsWorkflowCommandError>;
    readonly status: (
      input: VcsStatusInput,
    ) => Effect.Effect<VcsStatusResult, GitManagerServiceError>;
    readonly localStatus: (
      input: VcsStatusInput,
      options?: GitManager.GitLocalStatusOptions & PluginStatusRequest,
    ) => Effect.Effect<VcsStatusLocalResult, GitManagerServiceError>;
    /**
     * Atelier fork: a mark for `requestedAt`, taken when a refresh starts, so its parts share one
     * VCS plugin status read. Git checkouts read each part live and ignore it.
     */
    readonly markStatusRequest: Effect.Effect<number>;
    /**
     * Atelier fork: the VCS a folder answers to, found by its markers alone: no status runs, so
     * callers that only need the kind skip a plugin's process spawns. Null outside a repository.
     */
    readonly vcsKind: (cwd: string) => Effect.Effect<VcsDriverKind | null, GitManagerServiceError>;
    readonly currentBranch: (cwd: string) => Effect.Effect<string | null, GitManagerServiceError>;
    /** The checked-out branch and the driver that owns it, from one detection. Null outside a repository. */
    readonly headRef: (
      cwd: string,
    ) => Effect.Effect<
      { readonly refName: string | null; readonly kind: VcsDriverKind } | null,
      GitManagerServiceError
    >;
    readonly upstreamDivergence: (
      cwd: string,
      options?: PluginStatusRequest,
    ) => Effect.Effect<
      {
        readonly refName: string;
        readonly aheadCount: number;
        readonly behindCount: number;
        /** Git's own read, reusable by the next remote status; other drivers have none. */
        readonly details?: GitVcsDriver.GitRemoteStatusDetails;
      } | null,
      GitManagerServiceError
    >;
    readonly remoteStatus: (
      input: VcsStatusInput,
      options?: GitManager.GitRemoteStatusOptions & PluginStatusRequest,
    ) => Effect.Effect<VcsStatusRemoteResult | null, GitManagerServiceError>;
    readonly invalidateLocalStatus: (cwd: string) => Effect.Effect<void, never>;
    readonly invalidateRemoteStatus: (cwd: string) => Effect.Effect<void, never>;
    readonly readStatusRefreshRefs: GitVcsDriver.GitVcsDriver["Service"]["readStatusRefreshRefs"];
    readonly readStatusPoll: GitVcsDriver.GitVcsDriver["Service"]["readStatusPoll"];
    readonly readRefSnapshot: GitVcsDriver.GitVcsDriver["Service"]["readRefSnapshot"];
    readonly invalidateStatus: (cwd: string) => Effect.Effect<void, never>;
    /** The checkout's own HEAD file, inside a linked worktree's admin directory when there is one. */
    readonly headPath: (cwd: string) => Effect.Effect<string | null, never>;
    readonly pullCurrentBranch: (
      cwd: string,
    ) => Effect.Effect<VcsPullResult, VcsWorkflowCommandError>;
    readonly autoPullDefaultBranch: (
      cwd: string,
      expectedBranch: string,
    ) => Effect.Effect<
      VcsPullResult | "checkout-changed" | "not-on-default-branch" | "working-tree-changes",
      VcsWorkflowCommandError
    >;
    readonly runStackedAction: (
      input: GitRunStackedActionInput,
      options?: GitManager.GitRunStackedActionOptions,
    ) => Effect.Effect<GitRunStackedActionResult, GitManagerServiceError>;
    readonly resolvePullRequest: (
      input: GitPullRequestRefInput,
    ) => Effect.Effect<GitResolvePullRequestResult, GitManagerServiceError>;
    readonly preparePullRequestThread: (
      input: GitPreparePullRequestThreadInput,
    ) => Effect.Effect<GitPreparePullRequestThreadResult, GitManagerServiceError>;
    readonly listRefs: (
      input: ListRefsRequest,
    ) => Effect.Effect<VcsListRefsResult, VcsWorkflowCommandError>;
    readonly createWorktree: (
      input: VcsCreateWorktreeInput,
      options?: GitVcsDriver.CreateWorktreeOptions,
    ) => Effect.Effect<VcsCreateWorktreeResult, VcsWorkflowCommandError>;
    readonly listWorktrees: (
      cwd: string,
    ) => Effect.Effect<ReadonlyArray<string>, VcsWorkflowCommandError>;
    /**
     * Atelier fork: a VCS plugin's worktree entries, read afresh, each with the ref it names. The
     * branch picker's list is no substitute: it hides a failed listing and keeps one path per ref.
     */
    readonly listWorktreeRefs: (
      cwd: string,
    ) => Effect.Effect<ReadonlyArray<WorktreeRef>, VcsWorkflowCommandError>;
    readonly updateWorktreeSubmodules: (input: {
      readonly cwd: string;
      readonly worktreePath: string;
    }) => Effect.Effect<void, VcsWorkflowCommandError>;
    /** Atelier fork: brings a VCS plugin's remote branches starting with `refPrefix` into its refs. */
    readonly fetchRefs: (input: VcsFetchRefsInput) => Effect.Effect<void, VcsWorkflowCommandError>;
    /**
     * Atelier fork: the user picked a remote branch, so a VCS plugin forgets the other branches
     * the fetches by prefix that brought it in.
     */
    readonly refPicked: (input: VcsRefPickedInput) => Effect.Effect<void, VcsWorkflowCommandError>;
    readonly listLocalBranchNames: (
      cwd: string,
    ) => Effect.Effect<string[], VcsWorkflowCommandError>;
    readonly fetchRemote: (input: {
      readonly cwd: string;
      readonly remoteName: string;
      readonly refName?: string;
    }) => Effect.Effect<void, VcsWorkflowCommandError>;
    readonly remoteExists: (input: {
      readonly cwd: string;
      readonly remoteName: string;
    }) => Effect.Effect<boolean, VcsWorkflowCommandError>;
    readonly remoteBranchExists: (input: {
      readonly cwd: string;
      readonly remoteName: string;
      readonly refName: string;
    }) => Effect.Effect<boolean, VcsWorkflowCommandError>;
    readonly resolvePrimaryRemoteName: (
      cwd: string,
    ) => Effect.Effect<string, VcsWorkflowCommandError>;
    readonly resolvePublishedBranchRef: (
      cwd: string,
      branch: string,
    ) => Effect.Effect<string | null, VcsWorkflowCommandError>;
    readonly resolveRemoteTrackingCommit: (input: {
      readonly cwd: string;
      readonly refName: string;
      readonly fallbackRemoteName: string;
    }) => Effect.Effect<
      { readonly commitSha: string; readonly remoteRefName: string },
      VcsWorkflowCommandError
    >;
    readonly resolveWorktreeBaseRemote: (
      input: GitVcsDriver.GitFetchWorktreeBaseCommitInput,
    ) => Effect.Effect<GitVcsDriver.GitWorktreeBaseRemote | null, VcsWorkflowCommandError>;
    readonly fetchWorktreeBaseCommit: (input: {
      readonly cwd: string;
      readonly refName: string;
      readonly remote?: GitVcsDriver.GitWorktreeBaseRemote;
    }) => Effect.Effect<
      {
        readonly commitSha: string;
        readonly remoteRefName: string;
        /** Atelier fork: a VCS plugin's base as it named it, used as is instead of a Git ref. */
        readonly baseRefName?: string;
      } | null,
      VcsWorkflowCommandError
    >;
    readonly resolveDefaultBranchName: (
      cwd: string,
      remoteName: string,
    ) => Effect.Effect<string | null, VcsWorkflowCommandError>;
    readonly removeWorktree: (
      input: RemoveWorktreeRequest,
    ) => Effect.Effect<void, VcsWorkflowCommandError>;
    readonly pruneWorktrees: (input: {
      readonly cwd: string;
    }) => Effect.Effect<void, VcsWorkflowCommandError>;
    readonly deleteLocalBranch: (
      input: GitVcsDriver.GitDeleteLocalBranchInput,
    ) => Effect.Effect<void, VcsWorkflowCommandError>;
    readonly createRef: (
      input: VcsCreateRefInput,
    ) => Effect.Effect<VcsCreateRefResult, VcsWorkflowCommandError>;
    readonly switchRef: (
      input: VcsSwitchRefInput,
    ) => Effect.Effect<VcsSwitchRefResult, VcsWorkflowCommandError>;
    readonly renameBranch: (input: {
      readonly exactName?: boolean;
      readonly cwd: string;
      readonly oldBranch: string;
      readonly newBranch: string;
    }) => Effect.Effect<{ readonly branch: string }, GitManagerServiceError>;
    /** Atelier fork: whether the checkout's VCS can rename a branch, as a plugin may not. */
    readonly canRenameBranch: (cwd: string) => Effect.Effect<boolean>;
  }
>()("t3/git/GitWorkflowService") {}

function nonRepositoryLocalStatus(
  reason?: VcsStatusLocalResult["nonRepositoryReason"],
): VcsStatusLocalResult {
  return {
    isRepo: false,
    ...(reason === undefined ? {} : { nonRepositoryReason: reason }),
    hasPrimaryRemote: false,
    isDefaultRef: false,
    refName: null,
    hasWorkingTreeChanges: false,
    workingTree: {
      files: [],
      insertions: 0,
      deletions: 0,
    },
  };
}

function nonRepositoryStatus(
  reason?: VcsStatusLocalResult["nonRepositoryReason"],
): VcsStatusResult {
  return {
    ...nonRepositoryLocalStatus(reason),
    hasUpstream: false,
    aheadCount: 0,
    behindCount: 0,
    aheadOfDefaultCount: 0,
    pr: null,
  };
}

function nonRepositoryListRefs(): VcsListRefsResult {
  return {
    refs: [],
    isRepo: false,
    hasPrimaryRemote: false,
    nextCursor: null,
    totalCount: 0,
  };
}

const detectionDetail = (cause: VcsError, fallback: string) =>
  cause._tag === "VcsRepositoryDetectionError" ? cause.detail : fallback;

type DriverHandle = VcsDriverRegistry.VcsDriverHandle;
type VcsCheckoutMode = NonNullable<
  NonNullable<VcsStatusLocalResult["capabilities"]>["changeRequestCheckout"]
>[number];

function unsupported(handle: DriverHandle, operation: string) {
  return new VcsUnsupportedOperationError({
    kind: handle.kind,
    operation,
    detail: "The selected VCS driver does not support this operation.",
  });
}

function route<A, E>(
  handle: DriverHandle,
  operation: string,
  runGit: () => Effect.Effect<A, E>,
  runDriver?: (ops: VcsWorkflowOps) => Effect.Effect<A, VcsWorkflowCommandError> | undefined,
): Effect.Effect<A, E | VcsWorkflowCommandError> {
  if (handle.kind === GIT_VCS_KIND) return runGit();
  return runDriver?.(handle.driver.workflow ?? {}) ?? Effect.fail(unsupported(handle, operation));
}

/** Ref names a driver lists, for the checks a worktree launch runs before it creates one. */
function driverRefNames(ops: VcsWorkflowOps, cwd: string, local: boolean) {
  return ops
    .listRefs?.({ cwd, live: true, ...(local ? { refKind: "local" as const } : {}) })
    .pipe(Effect.map((result) => result.refs.map((ref) => ref.name)));
}

function driverStatus(
  handle: DriverHandle,
  input: VcsStatusInput,
): Effect.Effect<VcsStatusResult, VcsWorkflowCommandError> {
  return (
    handle.driver.workflow?.status?.(input) ??
    Effect.fail(unsupported(handle, "GitWorkflowService.status"))
  );
}

function withCapabilities<A extends VcsStatusLocalResult>(handle: DriverHandle, status: A): A {
  const capabilities = handle.driver.capabilities;
  return capabilities ? { ...status, capabilities } : status;
}

const runDriverAction = Effect.fn("GitWorkflowService.runDriverAction")(function* (
  handle: DriverHandle,
  input: GitRunStackedActionInput,
  options: GitManager.GitRunStackedActionOptions | undefined,
  gitManager: Pick<
    GitManager.GitManager["Service"],
    "writeCommitMessage" | "writePullRequestContent"
  >,
  changeRequests: PluginChangeRequests["Service"] | undefined,
) {
  const { action, cwd } = input;
  const { writeCommitMessage } = gitManager;
  const opensChangeRequest = action === "create_pr" || action === "commit_push_pr";
  // A change request needs a host plugin that serves the repository and can create one.
  const host = opensChangeRequest
    ? yield* changeRequests?.host(cwd, { refresh: true }) ?? Effect.succeed(null)
    : null;
  if (opensChangeRequest && (changeRequests === undefined || host?.creates !== true))
    return yield* unsupported(handle, "create_pr");
  const ops = handle.driver.workflow;
  const commitsOnly = action === "commit";
  const commit = action === "push" || action === "create_pr" ? undefined : ops?.commit;
  // "Create PR" pushes only what is not pushed yet.
  const initial = opensChangeRequest ? yield* driverStatus(handle, { cwd }) : null;
  const needsPush =
    action !== "create_pr" || initial === null || !initial.hasUpstream || initial.aheadCount > 0;
  const push = commitsOnly || !needsPush ? undefined : ops?.push;
  const createBranch = input.featureBranch ? ops?.createBranch : undefined;
  // Check the whole request before committing anything on a driver that cannot push.
  if (input.featureBranch && (!createBranch || action === "push" || action === "create_pr"))
    return yield* unsupported(handle, "featureBranch");
  if (action !== "push" && action !== "create_pr" && !commit)
    return yield* unsupported(handle, "commit");
  if (!commitsOnly && needsPush && !push) return yield* unsupported(handle, "push");
  // A change request with no base branch, or from the base branch, is refused before anything
  // is committed or pushed, unless the branch's one is already open. An action that starts a
  // branch of its own leaves the base branch, so only an unknown one stops it.
  if (opensChangeRequest && changeRequests !== undefined) {
    const head = createBranch ? null : (yield* driverStatus(handle, { cwd })).refName;
    const base = yield* changeRequests.defaultBranch(cwd);
    const unknownBase =
      "The repository's default branch is unknown, so there is no branch to merge into.";
    const blocked = createBranch
      ? base === null
        ? unknownBase
        : null
      : head === null
        ? "Check out a branch first."
        : base === null
          ? unknownBase
          : base === head
            ? `${base} is the base branch. Check out a feature branch first.`
            : null;
    if (
      blocked !== null &&
      (head === null ||
        (yield* changeRequests.find({ cwd, branch: head, refresh: true }))?.state !== "open")
    )
      return yield* new GitCommandError({
        vcs: handle.kind,
        operation: `${handle.kind}.createChangeRequest`,
        command: "createChangeRequest",
        cwd,
        detail: blocked,
      });
  }
  // Refused before a branch is started, so a failed request leaves the checkout as it was.
  if (commit && input.filePaths && handle.driver.capabilities?.supportsPartialCommit === false)
    return yield* unsupported(handle, "commit selected files");
  // A plugin reads the selection one path per line.
  if (commit && input.filePaths?.some((filePath) => /[\r\n]/.test(filePath)))
    return yield* unsupported(handle, "commit a file whose name has a line break");
  if (input.expectedBranch !== undefined) {
    const { refName } = yield* driverStatus(handle, { cwd });
    if (refName !== input.expectedBranch) {
      return yield* new GitManagerError({
        operation: "runStackedAction",
        cwd,
        detail: `${input.expectedBranch} is no longer checked out at ${cwd}. Nothing was changed.`,
      });
    }
  }

  const context = { action, cwd, actionId: options?.actionId ?? input.actionId };
  const reporter = options?.progressReporter;
  const phases: Array<"branch" | "commit" | "push" | "pr"> = [];
  if (createBranch) phases.push("branch");
  if (commit) phases.push("commit");
  if (push) phases.push("push");
  if (opensChangeRequest) phases.push("pr");
  if (reporter) yield* reporter.publish({ ...context, kind: "action_started", phases });
  const skipped = { status: "skipped_not_requested" } as const;
  const runPhase = <A, E extends { readonly message: string }>(
    phase: "branch" | "commit" | "push" | "pr",
    effect: Effect.Effect<A, E>,
  ) =>
    reporter
      ? reporter.publish({ ...context, kind: "phase_started", phase, label: phase }).pipe(
          Effect.andThen(effect),
          Effect.tapError((error) =>
            reporter.publish({ ...context, kind: "action_failed", phase, message: error.message }),
          ),
        )
      : effect;

  const selected = input.filePaths ? new Set(input.filePaths) : null;
  type ChangedFile = VcsStatusResult["workingTree"]["files"][number];
  const selectedFiles = (status: VcsStatusResult) =>
    status.workingTree.files.filter((file) => selected === null || selected.has(file.path));
  // What the action commits, read once before it is committed: the commit message is written
  // from it, and so is a change request opened by the same action, which has no other diff.
  let changes: { readonly summary: string; readonly patch: string } | undefined;
  const describeChanges = Effect.fnUntraced(function* (files: ReadonlyArray<ChangedFile>) {
    if (changes !== undefined) return changes;
    // The files to describe are always named, so a diff that takes a file list gets one.
    const patch = yield* (
      ops?.workingDiff?.({ cwd, filePaths: files.map((file) => file.path) }) ?? Effect.succeed("")
    ).pipe(Effect.orElseSucceed(() => ""));
    changes = {
      summary: files
        .map((file) => `${file.path} (+${file.insertions} -${file.deletions})`)
        .join("\n"),
      patch,
    };
    return changes;
  });

  // The message, and for a new branch its name, written as for Git from what the driver says
  // changed. Null when nothing selected changed.
  const writeMessage = Effect.fn("GitWorkflowService.writeDriverCommitMessage")(function* (
    includeBranch: boolean,
  ) {
    const typed = input.commitMessage?.trim();
    const status = yield* driverStatus(handle, { cwd });
    const files = selectedFiles(status);
    if (files.length === 0) return null;
    // Checked before a branch is started: a plugin may list every file one per line.
    if (includeBranch && files.some((file) => /[\r\n]/.test(file.path)))
      return yield* unsupported(handle, "commit a file whose name has a line break");
    // A typed message needs no diff, but the change request this action opens still does.
    if (typed) {
      if (opensChangeRequest) yield* describeChanges(files);
      return { commitMessage: typed };
    }
    if (reporter)
      yield* reporter.publish({
        ...context,
        kind: "phase_started",
        phase: includeBranch ? "branch" : "commit",
        label: "Generating commit message...",
      });
    const { summary, patch } = yield* describeChanges(files);
    const subjects = yield* (
      ops?.recentCommitSubjects?.({ cwd }) ?? Effect.succeed<ReadonlyArray<string>>([])
    ).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
    return yield* writeCommitMessage({
      cwd,
      threadId: input.threadId,
      projectId: input.projectId,
      branch: status.refName,
      summary,
      patch,
      subjects,
      includeBranch,
    });
  });

  let prepared: { readonly commitMessage: string; readonly branch?: string | undefined } | null =
    null;
  const branch: GitRunStackedActionResult["branch"] = createBranch
    ? yield* runPhase(
        "branch",
        Effect.gen(function* () {
          const message = yield* writeMessage(true);
          prepared = message;
          if (message === null)
            return yield* new GitCommandError({
              vcs: handle.kind,
              operation: `${handle.kind}.featureBranch`,
              command: "createBranch",
              cwd,
              detail: "Cannot create a feature branch because there are no changes to commit.",
            });
          const listed = ops ? driverRefNames(ops, cwd, true) : undefined;
          const existing =
            listed === undefined
              ? []
              : yield* listed.pipe(Effect.orElseSucceed((): string[] => []));
          const name = resolveAutoFeatureBranchName(
            existing,
            message.branch ?? sanitizeFeatureBranchName(message.commitMessage.split("\n")[0] ?? ""),
          );
          yield* createBranch({ cwd, refName: name });
          return { status: "created" as const, name };
        }),
      )
    : skipped;
  // Read after the branch is made: a plugin may name it otherwise than asked.
  const meant = !opensChangeRequest
    ? null
    : branch.status === "created"
      ? (yield* driverStatus(handle, { cwd })).refName
      : (initial?.refName ?? null);
  const committed: GitRunStackedActionResult["commit"] = commit
    ? yield* runPhase(
        "commit",
        Effect.gen(function* () {
          const message = prepared ?? (yield* writeMessage(false));
          if (message === null) return { status: "skipped_no_changes" as const };
          return yield* commit({
            cwd,
            commitMessage: message.commitMessage,
            filePaths: input.filePaths,
          });
        }),
      )
    : skipped;
  // A change request is for the branch the action began on, or the one it made: another one
  // checked out since is neither pushed nor opened in its place. Compared as the checkout
  // names a branch, not as a push prints it.
  const moved = (now: string | null) =>
    meant === null || now === meant
      ? null
      : new GitCommandError({
          vcs: handle.kind,
          operation: `${handle.kind}.createChangeRequest`,
          command: "createChangeRequest",
          cwd,
          detail: `${now ?? "Another revision"} was checked out during this action, which began on ${meant}. Check out ${meant}, then try again.`,
        });
  if (push && meant !== null) {
    const left = moved((yield* driverStatus(handle, { cwd })).refName);
    if (left !== null) return yield* left;
  }
  const pushed: GitRunStackedActionResult["push"] = push
    ? yield* runPhase("push", push({ cwd }))
    : skipped;
  const terms = sourceControlDefinitions.get(host?.provider.kind ?? "unknown").changeRequest;
  const pr: GitRunStackedActionResult["pr"] =
    opensChangeRequest && changeRequests !== undefined
      ? yield* runPhase(
          "pr",
          Effect.gen(function* () {
            const status = yield* driverStatus(handle, { cwd });
            const headBranch = status.refName;
            if (headBranch === null)
              return yield* new GitCommandError({
                vcs: handle.kind,
                operation: `${handle.kind}.createChangeRequest`,
                command: "createChangeRequest",
                cwd,
                detail: `Check out a branch to create ${terms.shortLabelWithArticle}.`,
              });
            const left = moved(headBranch);
            if (left !== null) return yield* left;
            // Asked of the repository the push went to: a remote changed since is refused.
            const existing = yield* changeRequests.find({
              cwd,
              branch: headBranch,
              refresh: true,
              ...(host === null ? {} : { repository: host.repository }),
            });
            if (existing?.state === "open")
              return {
                status: "opened_existing" as const,
                url: existing.url,
                number: existing.number,
                baseBranch: existing.baseRef,
                headBranch: existing.headRef,
                title: existing.title,
              };
            const baseBranch = yield* changeRequests.defaultBranch(cwd);
            if (baseBranch === null || baseBranch === headBranch)
              return yield* new GitCommandError({
                vcs: handle.kind,
                operation: `${handle.kind}.createChangeRequest`,
                command: "createChangeRequest",
                cwd,
                detail:
                  baseBranch === null
                    ? `The repository's default branch is unknown, so ${terms.shortLabelWithArticle} has no branch to merge into.`
                    : `${baseBranch} is the base branch. Check out a feature branch to create ${terms.shortLabelWithArticle}.`,
              });
            if (reporter)
              yield* reporter.publish({
                ...context,
                kind: "phase_started",
                phase: "pr",
                label: `Generating ${terms.shortLabel} content...`,
              });
            const subjects = yield* (
              ops?.recentCommitSubjects?.({ cwd }) ?? Effect.succeed<ReadonlyArray<string>>([])
            ).pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));
            const content = yield* gitManager.writePullRequestContent({
              cwd,
              threadId: input.threadId,
              projectId: input.projectId,
              baseBranch,
              headBranch,
              subjects,
              ...(changes === undefined
                ? {}
                : { diffSummary: changes.summary, diffPatch: changes.patch }),
            });
            if (reporter)
              yield* reporter.publish({
                ...context,
                kind: "phase_started",
                phase: "pr",
                label: `Creating ${terms.singular}...`,
              });
            return yield* changeRequests.create({
              cwd,
              branch: headBranch,
              baseBranch,
              ...content,
              ...(host === null ? {} : { repository: host.repository }),
            });
          }),
        )
      : skipped;
  const opened = pr.status === "created" || pr.status === "opened_existing";
  const result: GitRunStackedActionResult = {
    action,
    branch,
    commit: committed,
    push: pushed,
    pr,
    toast: opened
      ? {
          title: `${pr.status === "created" ? "Created" : "Opened"} ${terms.shortLabel}${pr.number ? ` #${pr.number}` : ""}`,
          ...(pr.title ? { description: pr.title } : {}),
          cta: pr.url
            ? { kind: "open_pr", label: `View ${terms.shortLabel}`, url: pr.url }
            : { kind: "none" },
        }
      : { title: "Done", cta: { kind: "none" } },
  };
  if (reporter) yield* reporter.publish({ ...context, kind: "action_finished", result });
  return result;
});

type GitWorkflowManager = Pick<
  GitManager.GitManager["Service"],
  | "status"
  | "localStatus"
  | "remoteStatus"
  | "invalidateLocalStatus"
  | "invalidateRemoteStatus"
  | "invalidateStatus"
  | "resolvePullRequest"
  | "preparePullRequestThread"
  | "runStackedAction"
  | "createWorktree"
  | "updateWorktreeSubmodules"
  // Atelier fork: a VCS plugin's stacked action writes its texts with the same generator.
  | "writeCommitMessage"
  | "writePullRequestContent"
  | "notePullRequestState"
>;

const makeWithGitManager = Effect.fn("GitWorkflowService.makeWithGitManager")(function* (
  gitManager: GitWorkflowManager,
) {
  const registry = yield* VcsDriverRegistry.VcsDriverRegistry;
  const git = yield* GitVcsDriver.GitVcsDriver;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // Atelier fork: a VCS plugin's repository gets its host and change request from a host plugin.
  const changeRequests = Option.getOrUndefined(yield* Effect.serviceOption(PluginChangeRequests));
  const plugins = Option.getOrUndefined(yield* Effect.serviceOption(VcsPluginDrivers));

  // Atelier fork: Initialize Git helps neither a removed worktree nor a plugin that cannot read
  // its own checkout right now.
  const nonRepositoryReason = Effect.fnUntraced(function* (cwd: string) {
    if (!(yield* fileSystem.exists(cwd).pipe(Effect.orElseSucceed(() => true))))
      return "folderMissing" as const;
    if (yield* pluginMarksBeforeGit(fileSystem, path, cwd, plugins?.installedMarkers() ?? []))
      return "pluginCheckout" as const;
    return undefined;
  });

  const withHost = Effect.fnUntraced(function* <A extends VcsStatusLocalResult>(
    handle: DriverHandle,
    cwd: string,
    status: A,
  ) {
    const withoutHost = withCapabilities(handle, status);
    if (changeRequests === undefined) return withoutHost;
    // A host plugin's change request is checked out from its branch: read by number, then
    // fetched and checked out by the repository's VCS.
    const checkoutModes = (kind: string): VcsCheckoutMode[] => {
      if (!changeRequests.readsByNumber(kind)) return [];
      if (handle.kind === GIT_VCS_KIND) return ["local", "worktree"];
      const ops = handle.driver.workflow;
      if (ops?.fetchWorktreeBase === undefined) return [];
      return [
        ...(ops.checkoutBranch === undefined ? [] : (["local"] as const)),
        ...(ops.createWorktree === undefined ? [] : (["worktree"] as const)),
      ];
    };
    const withCheckout = <S extends VcsStatusLocalResult>(result: S, kind: string): S =>
      result.capabilities === undefined || changeRequests.hostCreates(kind) === undefined
        ? result
        : {
            ...result,
            capabilities: { ...result.capabilities, changeRequestCheckout: checkoutModes(kind) },
          };
    if (handle.kind === GIT_VCS_KIND) {
      const kind = withoutHost.sourceControlProvider?.kind;
      const local = kind === undefined ? withoutHost : withCheckout(withoutHost, kind);
      // Git's own status names its host; a host plugin without `createChangeRequest` cannot
      // open a change request, which the client learns here.
      const creates = kind === undefined ? undefined : changeRequests.hostCreates(kind);
      if (creates !== false || local.capabilities === undefined) return local;
      // Status names the host of the branch's remote; a create goes to the one `origin` names,
      // which may be a host that can open one.
      const destination = yield* changeRequests.host(cwd);
      return destination !== null && changeRequests.hostCreates(destination.provider.kind) !== false
        ? local
        : { ...local, capabilities: { ...local.capabilities, supportsChangeRequests: false } };
    }
    if (!(yield* changeRequests.handles(cwd))) return withoutHost;
    const host = yield* changeRequests.host(cwd);
    if (host === null) return withoutHost;
    return withCheckout(
      {
        ...withoutHost,
        // A host was found through one of the repository's remotes, whatever its status left out.
        hasPrimaryRemote: true,
        sourceControlProvider: host.provider,
        ...(withoutHost.capabilities === undefined
          ? {}
          : {
              capabilities: { ...withoutHost.capabilities, supportsChangeRequests: host.creates },
            }),
      },
      host.provider.kind,
    );
  });

  /** The remote part of a plugin's status, with the branch's change request from its host. */
  const withChangeRequest = Effect.fnUntraced(function* (cwd: string, status: VcsStatusResult) {
    const branch = status.refName;
    if (changeRequests === undefined || branch === null) return status;
    if (!(yield* changeRequests.handles(cwd))) return status;
    const host = yield* changeRequests.host(cwd);
    if (host === null) return status;
    const found = yield* changeRequests.find({ cwd, branch }).pipe(
      Effect.catch((error) =>
        Effect.logWarning("VCS plugin change request lookup failed", {
          provider: error.provider,
          detail: error.detail,
        }).pipe(Effect.as(null)),
      ),
    );
    // As a Git lookup does: a state other than the one last seen is synced to its threads now.
    if (found !== null) yield* gitManager.notePullRequestState(found);
    // As for Git: a merged or closed match on the default branch is old history, not its own.
    const pr =
      found === null || (status.isDefaultRef && found.state !== "open")
        ? null
        : {
            number: found.number,
            title: found.title,
            url: found.url,
            baseRef: found.baseRef,
            headRef: found.headRef,
            state: found.state,
            updatedAt: found.updatedAt,
          };
    return {
      ...status,
      pr,
      // The plugin cannot count a branch's commits beyond the default one; any other branch
      // may hold work to open a change request for.
      ...(host.creates && status.aheadOfDefaultCount === undefined
        ? {
            aheadOfDefaultCount: status.isDefaultRef
              ? status.aheadCount
              : Math.max(status.aheadCount, 1),
          }
        : {}),
    };
  });
  const pluginStatus = (handle: DriverHandle, input: VcsStatusInput, requestedAt?: number) =>
    sharedStatus(handle, input, requestedAt).pipe(
      Effect.flatMap((status) => withChangeRequest(input.cwd, status)),
    );
  const automaticFetchInterval = yield* VcsAutomaticFetchInterval;
  const pluginBackgroundFetch = yield* makePluginBackgroundFetch;
  const refBatches = Option.getOrUndefined(yield* Effect.serviceOption(PluginRefBatches));
  // One key per checkout, however its path is spelled.
  const checkoutKey = (handle: DriverHandle) =>
    fileSystem.realPath(handle.repository.rootPath).pipe(
      Effect.orElseSucceed(() => handle.repository.rootPath),
      Effect.flatMap((root) => withoutFirmlink(fileSystem, root)),
    );
  const statusReads = yield* makePluginStatusReads<VcsWorkflowCommandError>();
  const sharedStatus = Effect.fnUntraced(function* (
    handle: DriverHandle,
    input: VcsStatusInput,
    requestedAt?: number,
  ) {
    const root = yield* checkoutKey(handle);
    const real = yield* fileSystem
      .realPath(input.cwd)
      .pipe(Effect.orElseSucceed(() => path.resolve(input.cwd)));
    // One queue per folder and plugin however the folder is spelled.
    const folder = `${handle.kind}\0${yield* withoutFirmlink(fileSystem, real)}`;
    const run = driverStatus(handle, input);
    // Reuse checks the branch with readHead; without it, every call reads afresh as before.
    const readHead = handle.driver.workflow?.readHead;
    const mark = readHead === undefined ? undefined : requestedAt;
    const { status, fresh } = yield* statusReads.read(root, folder, mark, run);
    if (fresh || readHead === undefined) return status;
    // A reused read predates this call: it serves only while its branch is still checked out,
    // read after the caller's own branch observations, so a newer published branch stays.
    const head = yield* readHead({ cwd: input.cwd }).pipe(Effect.option);
    if (Option.isSome(head) && head.value === status.refName) {
      // A fetch that ended during the check, or a newer read, supersedes the checked one.
      const again = yield* statusReads.read(root, folder, mark, run);
      if (again.fresh || again.status === status) return again.status;
    }
    return (yield* statusReads.read(root, folder, undefined, run)).status;
  });
  /** A fetch moves what `status` counts against, so no read from before its end serves later. */
  const marksFetch = <A, E, R>(handle: DriverHandle, fetch: Effect.Effect<A, E, R>) =>
    Effect.ensuring(fetch, Effect.flatMap(checkoutKey(handle), statusReads.fetched));
  // As Git's status fetches its upstream, on the same interval and with the same opt-out.
  const fetchPluginRemote = Effect.fnUntraced(function* (handle: DriverHandle, cwd: string) {
    const fetchRemote = handle.driver.workflow?.fetchRemote;
    if (fetchRemote === undefined) return;
    yield* pluginBackgroundFetch.run(
      yield* checkoutKey(handle),
      yield* automaticFetchInterval,
      marksFetch(handle, fetchRemote({ cwd })),
    );
  });

  // Only a plugin that declares the whole feature takes part, so another one's picks close nothing.
  const tracksFetchedRefs = (handle: DriverHandle) =>
    refBatches !== undefined &&
    handle.kind !== GIT_VCS_KIND &&
    handle.driver.capabilities?.supportsForgetRefs === true &&
    handle.driver.workflow?.forgetRefs !== undefined;

  /**
   * Forgets each group in the checkout its fetch ran in; a failure keeps the branches. Checkouts
   * go side by side, so one that waits on a hung fetch holds up no other. A plugin's failure also
   * goes to `onFailure`, for a pick someone waits on to show.
   */
  const forgetGroups = Effect.fn("GitWorkflowService.forgetGroups")(function* (
    groups: ReadonlyArray<ForgetGroup>,
    onFailure: (error: GitCommandError) => Effect.Effect<void> = () => Effect.void,
  ) {
    yield* Effect.forEach(
      groups,
      (group) =>
        Effect.gen(function* () {
          const handle = yield* registry.resolve({ cwd: group.cwd });
          const forgetRefs = handle.driver.workflow?.forgetRefs;
          if (refBatches === undefined || forgetRefs === undefined || !tracksFetchedRefs(handle))
            return;
          // A folder that now answers to another checkout, such as a nested one, is not where
          // these branches were fetched.
          if ((yield* checkoutKey(handle)) !== group.root) return;
          yield* pluginBackgroundFetch.exclusive(
            group.root,
            Effect.gen(function* () {
              // Read again in the checkout's turn: a branch picked while this waited stays.
              const refNames = yield* refBatches.retained(group);
              if (refNames.length > 0)
                yield* forgetRefs({ cwd: group.cwd, refNames }).pipe(Effect.tapError(onFailure));
            }),
          );
        }).pipe(
          Effect.catchCause((cause) =>
            Effect.logWarning("VCS plugin could not forget fetched branches", {
              cwd: group.cwd,
              cause,
            }),
          ),
        ),
      { discard: true, concurrency: "unbounded" },
    );
  });

  /**
   * A remote branch used for work: recorded now, so an acknowledged action keeps it, returning
   * what the batches that brought it forget.
   */
  const recordPick = (handle: DriverHandle, refName: string) =>
    refBatches === undefined || !tracksFetchedRefs(handle)
      ? Effect.succeed([])
      : refBatches
          .pick(refName)
          .pipe(
            Effect.catchCause((cause) =>
              Effect.logWarning("Could not record a picked VCS plugin branch", { cause }).pipe(
                Effect.as([]),
              ),
            ),
          );
  const scope = yield* Effect.scope;
  // The forget runs in the service's scope: a client that disconnects while it waits for the
  // checkout must not leave closed batches with branches nobody will forget. The pick answers at
  // the first plugin failure, as another checkout's forget may wait long for its lock.
  const notePick = Effect.fn("GitWorkflowService.notePick")(function* (
    handle: DriverHandle,
    refName: string,
  ) {
    const groups = yield* recordPick(handle, refName);
    if (groups.length === 0) return;
    const settled = yield* Deferred.make<GitCommandError | undefined>();
    yield* Effect.forkIn(
      forgetGroups(groups, (error) => Deferred.succeed(settled, error).pipe(Effect.asVoid)).pipe(
        Effect.ensuring(Deferred.succeed(settled, undefined)),
      ),
      scope,
    );
    const failure = yield* Deferred.await(settled);
    if (failure !== undefined) return yield* failure;
  });
  // A pick that comes with other work, such as a worktree's base, does not wait for the forget.
  const notePickInBackground = (handle: DriverHandle, refName: string) =>
    recordPick(handle, refName).pipe(
      Effect.flatMap((groups) => Effect.forkIn(forgetGroups(groups), scope)),
      Effect.asVoid,
    );

  // A batch nobody picked from is forgotten once it expires, checked a few times an hour.
  if (refBatches !== undefined) {
    // A sweep does not wait for its forgets, so one that hangs holds up no later sweep.
    const expire = refBatches.expire().pipe(
      Effect.flatMap((groups) => Effect.forkIn(forgetGroups(groups), scope)),
      Effect.catchCause((cause) =>
        Effect.logWarning("Could not expire fetched VCS plugin branches", { cause }),
      ),
    );
    yield* Effect.forkIn(
      Effect.forever(Effect.andThen(Effect.sleep(Duration.minutes(10)), expire)),
      scope,
    );
  }

  /** A fetch by prefix, alone in its checkout so its batch holds only what it brought. */
  // Untraced: its only caller, GitWorkflowService.fetchRefs, already spans it.
  const fetchRefsByPrefix = Effect.fnUntraced(function* (
    handle: DriverHandle,
    input: VcsFetchRefsInput,
  ) {
    const { fetchRefs } = handle.driver.workflow ?? {};
    if (fetchRefs === undefined) return yield* unsupported(handle, "GitWorkflowService.fetchRefs");
    if (refBatches === undefined || !tracksFetchedRefs(handle)) {
      const { failure } = yield* marksFetch(handle, fetchRefs(input));
      if (failure !== undefined) return yield* failure;
      return;
    }
    const root = yield* checkoutKey(handle);
    // The real folder, so a link pointed elsewhere later does not move the forget with it.
    const cwd = yield* fileSystem.realPath(input.cwd).pipe(Effect.orElseSucceed(() => input.cwd));
    // Recorded before the checkout's turn ends, so a forget waiting for it sees this batch.
    const { failure } = yield* pluginBackgroundFetch.exclusive(
      root,
      marksFetch(handle, fetchRefs(input)).pipe(
        Effect.tap(({ brought }) =>
          refBatches
            .record({ root, cwd, refNames: brought })
            .pipe(
              Effect.catchCause((cause) =>
                Effect.logWarning("Could not record fetched VCS plugin branches", { cause }),
              ),
            ),
        ),
      ),
    );
    if (failure !== undefined) return yield* failure;
  });

  // Nested projects and path aliases must share the checkout's branch-mutation lease.
  const withCheckoutLease = <A, E, R>(rootPath: string, effect: Effect.Effect<A, E, R>) =>
    fileSystem.realPath(rootPath).pipe(
      Effect.orElseSucceed(() => rootPath),
      Effect.flatMap((cwd) => withGitCheckoutLease(cwd, effect)),
    );

  const resolveWorkflow = Effect.fn("GitWorkflowService.resolveWorkflow")(function* (
    operation: string,
    cwd: string,
  ) {
    return yield* registry.resolve({ cwd }).pipe(
      Effect.mapError(
        (cause) =>
          new GitManagerError({
            operation,
            cwd,
            detail: detectionDetail(
              cause,
              "Failed to resolve the VCS driver for this Git workflow.",
            ),
            cause,
          }),
      ),
    );
  });

  const resolveCommand = Effect.fn("GitWorkflowService.resolveCommand")(function* (
    operation: string,
    cwd: string,
  ) {
    return yield* registry.resolve({ cwd }).pipe(
      Effect.mapError(
        (cause) =>
          new GitCommandError({
            operation,
            command: "vcs-route",
            cwd,
            detail: detectionDetail(
              cause,
              "Failed to resolve the VCS driver for this Git command.",
            ),
            cause,
          }),
      ),
    );
  });

  const detectWorkflow = Effect.fn("GitWorkflowService.detectWorkflow")(function* (
    operation: string,
    cwd: string,
  ) {
    return yield* registry.detect({ cwd }).pipe(
      Effect.mapError(
        (cause) =>
          new GitManagerError({
            operation,
            cwd,
            detail: "Failed to detect a VCS repository for this Git workflow.",
            cause,
          }),
      ),
    );
  });

  // Atelier fork: the checkout's own VCS pulls, Git or a plugin's, under the same lease.
  const withPullCheckoutLease = <A, E>(
    operation: string,
    cwd: string,
    pull: (handle: DriverHandle) => Effect.Effect<A, E>,
  ) =>
    resolveCommand(operation, cwd).pipe(
      Effect.flatMap((handle) => withCheckoutLease(handle.repository.rootPath, pull(handle))),
    );

  const detectCommand = Effect.fn("GitWorkflowService.detectCommand")(function* (
    operation: string,
    cwd: string,
  ) {
    return yield* registry.detect({ cwd }).pipe(
      Effect.mapError(
        (cause) =>
          new GitCommandError({
            operation,
            command: "vcs-route",
            cwd,
            detail: "Failed to detect a VCS repository for this Git command.",
            cause,
          }),
      ),
    );
  });

  const listWorktrees = makeListWorktrees(registry, git);

  const setupScripts = Option.getOrUndefined(
    yield* Effect.serviceOption(ProjectSetupScriptRunner.ProjectSetupScriptRunner),
  );
  /**
   * Atelier fork: a host plugin's change request in a VCS plugin's repository, checked out from
   * its branch: fetched with `fetchBase`, then a worktree on it or `checkoutBranch` in the folder.
   */
  const preparePluginPullRequestThread = Effect.fn(
    "GitWorkflowService.preparePluginPullRequestThread",
  )(function* (handle: DriverHandle, input: GitPreparePullRequestThreadInput) {
    const operation = "GitWorkflowService.preparePullRequestThread";
    const ops = handle.driver.workflow ?? {};
    const label = plugins?.describe(handle.kind)?.label ?? handle.kind;
    const refuse = (detail: string) => new GitManagerError({ operation, cwd: input.cwd, detail });
    if (changeRequests === undefined) return yield* unsupported(handle, operation);
    const found = yield* changeRequests.read(input);
    const pullRequest = GitManager.toResolvedPullRequest(found);
    const head = pullRequest.headBranch;
    if (pullRequest.state !== "open")
      return yield* refuse(
        `Pull request #${pullRequest.number} is ${pullRequest.state}: its branch may be gone or moved on, so only an open one is checked out.`,
      );
    const { fetchWorktreeBase, status, listRefs } = ops;
    if (fetchWorktreeBase === undefined || status === undefined)
      return yield* refuse(`The ${label} plugin has no fetchBase command to fetch ${head} with.`);
    // A branch fetched just now is the pull request's head. One the checkout already had is
    // brought up to it with `pull`, and is on it once it is level with its server branch: local
    // commits, or a pull from another branch, keep it off. Without `pull`, or when it fails, the
    // head is not confirmed.
    const catchUp = (cwd: string, baseRef: string) =>
      ops.pull === undefined
        ? Effect.succeed(false)
        : ops.pull({ cwd }).pipe(
            Effect.filterOrFail(
              (pulled) => pulled.upstreamRef === null || pulled.upstreamRef === baseRef,
              (pulled) => `pulled ${pulled.upstreamRef}, not ${baseRef}`,
            ),
            Effect.andThen(() => status({ cwd })),
            Effect.map((after) => after.aheadCount === 0 && after.behindCount === 0),
            Effect.catch((cause) =>
              Effect.logWarning("GitWorkflowService.preparePullRequestThread pull failed", {
                cwd,
                cause,
              }).pipe(Effect.as(false)),
            ),
          );
    const localBranch = (yield* (
      listRefs?.({ cwd: input.cwd, refKind: "local", live: true }) ?? Effect.succeed({ refs: [] })
    )).refs.find((ref) => ref.name === head);

    if (input.mode === "local") {
      const checkoutBranch = ops.checkoutBranch;
      if (checkoutBranch === undefined)
        return yield* refuse(
          `The ${label} plugin has no checkoutBranch command, so pull request #${pullRequest.number} can only be checked out in its own worktree.`,
        );
      return yield* withCheckoutLease(
        handle.repository.rootPath,
        Effect.gen(function* () {
          const before = yield* status({ cwd: input.cwd });
          if (before.workingTree.files.some((file) => file.untracked !== true))
            return yield* refuse(
              `This repository has uncommitted changes. Commit or stash them before checking out pull request #${pullRequest.number} here, or check it out in its own folder.`,
            );
          const { baseRef } = yield* marksFetch(
            handle,
            fetchWorktreeBase({ cwd: input.cwd, refName: head }),
          );
          yield* notePickInBackground(handle, baseRef);
          yield* checkoutBranch({ cwd: input.cwd, refName: head, baseRef });
          return {
            pullRequest,
            branch: head,
            worktreePath: null,
            isOnPullRequestHead: localBranch === undefined || (yield* catchUp(input.cwd, baseRef)),
          };
        }),
      );
    }

    const createWorktree = ops.createWorktree;
    if (createWorktree === undefined) return yield* unsupported(handle, operation);
    const root = yield* fileSystem
      .realPath(handle.repository.rootPath)
      .pipe(Effect.orElseSucceed(() => handle.repository.rootPath));
    const checkedOutAt =
      localBranch?.worktreePath == null
        ? null
        : yield* fileSystem
            .realPath(localBranch.worktreePath)
            .pipe(Effect.orElseSucceed(() => localBranch.worktreePath ?? ""));
    // A plugin may mark the folder's branch `current` and leave the folder out of its worktrees.
    if (localBranch?.current === true || checkedOutAt === root)
      return yield* refuse(
        "This PR branch is already checked out in the main repo. Use Local, or switch the main repo off that branch before creating a worktree thread.",
      );
    const { baseRef } = yield* marksFetch(
      handle,
      fetchWorktreeBase({ cwd: input.cwd, refName: head }),
    );
    yield* notePickInBackground(handle, baseRef);
    const relative = yield* relativeProjectFolder(fileSystem, path, root, input.cwd).pipe(
      Effect.orElseSucceed(() => ""),
    );
    if (checkedOutAt !== null) {
      // As for Git: the branch's worktree is the pull request's, brought up to its head.
      const isOnPullRequestHead = yield* catchUp(checkedOutAt, baseRef);
      const projectFolder = yield* worktreeProjectFolder(fileSystem, path, relative, checkedOutAt);
      return {
        pullRequest,
        branch: head,
        worktreePath: projectFolder ?? checkedOutAt,
        ...(projectFolder === null ? { projectFolderMissing: true } : {}),
        isOnPullRequestHead,
      };
    }
    // A branch kept from an earlier checkout comes back as it is, then catches up.
    const created = yield* createWorktree(
      localBranch === undefined
        ? { cwd: input.cwd, refName: baseRef, newRefName: head, baseRefName: baseRef, path: null }
        : { cwd: input.cwd, refName: head, path: null },
    );
    const isOnPullRequestHead =
      localBranch === undefined || (yield* catchUp(created.worktree.path, baseRef));
    const worktreePath = created.worktree.projectPath ?? created.worktree.path;
    if (input.threadId !== undefined && setupScripts !== undefined)
      yield* setupScripts
        .runForThread({ threadId: input.threadId, projectCwd: input.cwd, worktreePath })
        .pipe(
          Effect.catch((cause) =>
            Effect.logWarning("GitWorkflowService.preparePullRequestThread setup script failed", {
              threadId: input.threadId,
              worktreePath,
              cause,
            }),
          ),
        );
    return {
      pullRequest,
      branch: created.worktree.refName,
      worktreePath,
      ...(created.worktree.projectPath === null ? { projectFolderMissing: true } : {}),
      isOnPullRequestHead,
    };
  });

  const isGitCheckout = (cwd: string) =>
    registry.detect({ cwd }).pipe(
      Effect.map((handle) => handle?.kind === GIT_VCS_KIND),
      Effect.orElseSucceed(() => false),
    );

  const routeCommand = <A>(
    operation: string,
    cwd: string,
    runGit: () => Effect.Effect<A, GitCommandError>,
    runDriver?: (ops: VcsWorkflowOps) => Effect.Effect<A, GitCommandError> | undefined,
  ) =>
    resolveCommand(operation, cwd).pipe(
      Effect.flatMap((handle) => route(handle, operation, runGit, runDriver)),
    );

  const handleBranch = Effect.fn("GitWorkflowService.handleBranch")(function* (
    handle: DriverHandle,
    cwd: string,
  ) {
    if (handle.kind !== GIT_VCS_KIND) {
      const readHead = handle.driver.workflow?.readHead;
      return readHead ? yield* readHead({ cwd }) : (yield* sharedStatus(handle, { cwd })).refName;
    }
    const result = yield* git.execute({
      operation: "GitWorkflowService.currentBranch",
      cwd,
      args: ["symbolic-ref", "--quiet", "HEAD"],
      allowNonZeroExit: true,
      timeoutMs: 5_000,
    });
    if (result.exitCode === 0) {
      return trimAsciiWhitespace(result.stdout).replace(/^refs\/heads\//, "") || null;
    }
    if (result.exitCode === 1) return null;
    return yield* new GitCommandError({
      operation: "GitWorkflowService.currentBranch",
      command: "git symbolic-ref",
      cwd,
      argumentCount: 3,
      ...(result.exitCode === null ? {} : { exitCode: result.exitCode }),
      stdoutLength: result.stdout.length,
      stderrLength: result.stderr.length,
      detail: "Failed to read the checked-out branch.",
    });
  });

  return GitWorkflowService.of({
    repositoryRoot: Effect.fn("GitWorkflowService.repositoryRoot")(function (cwd) {
      return detectWorkflow("GitWorkflowService.repositoryRoot", cwd).pipe(
        Effect.map((handle) => handle?.repository.rootPath ?? null),
      );
    }),
    hasCommit: Effect.fn("GitWorkflowService.hasCommit")(function (input) {
      return routeCommand(
        "GitWorkflowService.hasCommit",
        input.cwd,
        () =>
          git
            .execute({
              operation: "GitWorkflowService.hasCommit",
              cwd: input.cwd,
              args: ["rev-parse", "--verify", `${input.refName}^{commit}`],
              allowNonZeroExit: true,
            })
            .pipe(Effect.map((result) => result.exitCode === 0)),
        // A driver cannot resolve arbitrary revisions; its createWorktree reports a bad base.
        (ops) => {
          const branch = /^refs\/heads\/(.+)$/.exec(input.refName)?.[1];
          const remoteBranch = /^refs\/remotes\/(.+)$/.exec(input.refName)?.[1];
          if (remoteBranch !== undefined)
            return ops
              .listRefs?.({ cwd: input.cwd, refKind: "remote", live: true })
              .pipe(Effect.map((result) => result.refs.some((ref) => ref.name === remoteBranch)));
          if (branch === undefined) return Effect.succeed(true);
          return driverRefNames(ops, input.cwd, true)?.pipe(
            Effect.map((names) => names.includes(branch)),
          );
        },
      );
    }),
    hasRefNamed: Effect.fn("GitWorkflowService.hasRefNamed")(function (input) {
      // Pattern characters would widen the ref match.
      if (/[*?[\\]/.test(input.refName)) return Effect.succeed(false);
      return routeCommand(
        "GitWorkflowService.hasRefNamed",
        input.cwd,
        () =>
          git
            .execute({
              operation: "GitWorkflowService.hasRefNamed",
              cwd: input.cwd,
              args: [
                "for-each-ref",
                "--count=1",
                "--format=%(refname)",
                `refs/**/${input.refName}`,
              ],
            })
            .pipe(Effect.map((result) => result.stdout.trim().length > 0)),
        (ops) =>
          driverRefNames(ops, input.cwd, false)?.pipe(
            Effect.map((names) => names.includes(input.refName)),
          ),
      );
    }),
    status: Effect.fn("GitWorkflowService.status")(function* (input) {
      const handle = yield* detectWorkflow("GitWorkflowService.status", input.cwd);
      if (!handle) return nonRepositoryStatus(yield* nonRepositoryReason(input.cwd));
      const status = yield* handle.kind === GIT_VCS_KIND
        ? gitManager.status(input)
        : pluginStatus(handle, input);
      return yield* withHost(handle, input.cwd, status);
    }),
    localStatus: Effect.fn("GitWorkflowService.localStatus")(function* (input, options) {
      const handle = yield* detectWorkflow("GitWorkflowService.localStatus", input.cwd);
      if (!handle) return nonRepositoryLocalStatus(yield* nonRepositoryReason(input.cwd));
      const local = yield* handle.kind === GIT_VCS_KIND
        ? gitManager.localStatus(input, options)
        : Effect.map(sharedStatus(handle, input, options?.requestedAt), toLocalStatusPart);
      return yield* withHost(handle, input.cwd, local);
    }),
    markStatusRequest: statusReads.markStatusRequest,
    vcsKind: Effect.fn("GitWorkflowService.vcsKind")(function* (cwd) {
      return (yield* detectWorkflow("GitWorkflowService.vcsKind", cwd))?.kind ?? null;
    }),
    currentBranch: Effect.fn("GitWorkflowService.currentBranch")(function* (cwd) {
      const handle = yield* detectWorkflow("GitWorkflowService.currentBranch", cwd);
      return handle ? yield* handleBranch(handle, cwd) : null;
    }),
    headRef: Effect.fn("GitWorkflowService.headRef")(function* (cwd) {
      const handle = yield* detectWorkflow("GitWorkflowService.headRef", cwd);
      return handle ? { refName: yield* handleBranch(handle, cwd), kind: handle.kind } : null;
    }),
    upstreamDivergence: Effect.fn("GitWorkflowService.upstreamDivergence")(
      function* (cwd, options) {
        // Git's status watcher already knows the checkout; keep its frequent probes on the fast path.
        if (registry.hasAdditionalDrivers) {
          const handle = yield* detectWorkflow("GitWorkflowService.upstreamDivergence", cwd);
          if (!handle) return null;
          if (handle.kind !== GIT_VCS_KIND) {
            const { hasUpstream, refName, aheadCount, behindCount } = yield* sharedStatus(
              handle,
              { cwd },
              options?.requestedAt,
            );
            return hasUpstream && refName !== null ? { refName, aheadCount, behindCount } : null;
          }
        }
        const details = yield* git.statusDetailsRemote(cwd, { refreshUpstream: false });
        return details.hasUpstream && details.branch !== null
          ? {
              refName: details.branch,
              aheadCount: details.aheadCount,
              behindCount: details.behindCount,
              details,
            }
          : null;
      },
    ),
    remoteStatus: Effect.fn("GitWorkflowService.remoteStatus")(function* (input, options) {
      const handle = yield* detectWorkflow("GitWorkflowService.remoteStatus", input.cwd);
      if (!handle) return null;
      if (handle.kind === GIT_VCS_KIND) return yield* gitManager.remoteStatus(input, options);
      if (options?.refreshUpstream !== false) yield* fetchPluginRemote(handle, input.cwd);
      return yield* Effect.map(
        pluginStatus(handle, input, options?.requestedAt),
        toRemoteStatusPart,
      );
    }),
    invalidateLocalStatus: gitManager.invalidateLocalStatus,
    invalidateRemoteStatus: gitManager.invalidateRemoteStatus,
    readStatusRefreshRefs: Effect.fn("GitWorkflowService.readStatusRefreshRefs")(function* (cwd) {
      if (registry.hasAdditionalDrivers && !(yield* isGitCheckout(cwd))) return null;
      return yield* git.readStatusRefreshRefs(cwd);
    }),
    readStatusPoll: Effect.fn("GitWorkflowService.readStatusPoll")(function* (...args) {
      if (registry.hasAdditionalDrivers) {
        const [cwd, , refreshUpstream] = args;
        const handle = yield* registry.detect({ cwd }).pipe(Effect.orElseSucceed(() => null));
        if (handle?.kind !== GIT_VCS_KIND) {
          // Atelier fork: the scheduled poll fetches Git's upstream here and then reads status
          // with the fetch opted out, so a plugin's remote is fetched here too. It has no digest.
          if (handle != null && refreshUpstream) yield* fetchPluginRemote(handle, cwd);
          return null;
        }
      }
      return yield* git.readStatusPoll(...args);
    }),
    readRefSnapshot: Effect.fn("GitWorkflowService.readRefSnapshot")(function* (cwd, refs) {
      if (registry.hasAdditionalDrivers && !(yield* isGitCheckout(cwd))) return null;
      return yield* git.readRefSnapshot(cwd, refs);
    }),
    invalidateStatus: gitManager.invalidateStatus,
    headPath: Effect.fn("GitWorkflowService.headPath")(function* (cwd) {
      // Clients keep watching threads whose worktree was removed; spawning there fails noisily.
      if (!(yield* fileSystem.exists(cwd).pipe(Effect.orElseSucceed(() => true)))) return null;
      if (registry.hasAdditionalDrivers && !(yield* isGitCheckout(cwd))) return null;
      return yield* git
        .execute({
          operation: "GitWorkflowService.headPath",
          cwd,
          args: ["rev-parse", "--path-format=absolute", "--git-path", "HEAD"],
          allowNonZeroExit: true,
        })
        .pipe(
          Effect.map((result) => (result.exitCode === 0 ? result.stdout.trim() || null : null)),
          Effect.orElseSucceed(() => null),
        );
    }),
    pullCurrentBranch: Effect.fn("GitWorkflowService.pullCurrentBranch")(function (cwd) {
      const operation = "GitWorkflowService.pullCurrentBranch";
      return withPullCheckoutLease(operation, cwd, (handle) =>
        route(
          handle,
          operation,
          () => git.pullCurrentBranch(cwd),
          (ops) => ops.pull?.({ cwd }),
        ),
      );
    }),
    autoPullDefaultBranch: Effect.fn("GitWorkflowService.autoPullDefaultBranch")(
      function (cwd, expectedBranch) {
        const operation = "GitWorkflowService.autoPullDefaultBranch";
        return withPullCheckoutLease(operation, cwd, (handle) =>
          handle.kind === GIT_VCS_KIND
            ? Effect.gen(function* () {
                const local = yield* git.statusDetailsLocal(cwd);
                if (
                  !local.isRepo ||
                  local.branch !== expectedBranch ||
                  !local.hasUpstream ||
                  local.aheadCount > 0 ||
                  local.behindCount <= 0
                )
                  return "checkout-changed" as const;
                if (!local.isDefaultBranch) return "not-on-default-branch" as const;
                if (local.hasWorkingTreeChanges) return "working-tree-changes" as const;
                return yield* git.pullCurrentBranch(cwd);
              })
            : // Atelier fork: a VCS plugin's checkout answers the same questions from its own
              // status, read afresh under the lease, and pulls with its own command.
              Effect.gen(function* () {
                const status = yield* sharedStatus(handle, { cwd });
                if (
                  !status.isRepo ||
                  status.refName !== expectedBranch ||
                  !status.hasUpstream ||
                  status.aheadCount > 0 ||
                  status.behindCount <= 0
                )
                  return "checkout-changed" as const;
                if (!status.isDefaultRef) return "not-on-default-branch" as const;
                if (status.hasWorkingTreeChanges) return "working-tree-changes" as const;
                return yield* (
                  handle.driver.workflow?.pull?.({ cwd }) ??
                  Effect.fail(unsupported(handle, operation))
                );
              }),
        );
      },
    ),
    runStackedAction: Effect.fn("GitWorkflowService.runStackedAction")(function* (input, options) {
      const handle = yield* resolveWorkflow("GitWorkflowService.runStackedAction", input.cwd);
      return yield* withCheckoutLease(
        handle.repository.rootPath,
        handle.kind === GIT_VCS_KIND
          ? gitManager.runStackedAction(input, options)
          : runDriverAction(handle, input, options, gitManager, changeRequests),
      );
    }),
    resolvePullRequest: Effect.fn("GitWorkflowService.resolvePullRequest")(function* (input) {
      const operation = "GitWorkflowService.resolvePullRequest";
      const handle = yield* resolveWorkflow(operation, input.cwd);
      if (handle.kind === GIT_VCS_KIND) return yield* gitManager.resolvePullRequest(input);
      // Atelier fork: a VCS plugin's repository reads it from its host plugin.
      if (changeRequests === undefined) return yield* unsupported(handle, operation);
      const found = yield* changeRequests.read(input);
      return { pullRequest: GitManager.toResolvedPullRequest(found) };
    }),
    preparePullRequestThread: Effect.fn("GitWorkflowService.preparePullRequestThread")(
      function* (input) {
        const operation = "GitWorkflowService.preparePullRequestThread";
        const handle = yield* resolveWorkflow(operation, input.cwd);
        if (handle.kind !== GIT_VCS_KIND)
          return yield* preparePluginPullRequestThread(handle, input);
        const prepare = gitManager.preparePullRequestThread(input);
        return yield* input.mode === "local"
          ? withCheckoutLease(handle.repository.rootPath, prepare)
          : prepare;
      },
    ),
    listRefs: Effect.fn("GitWorkflowService.listRefs")(function* (input) {
      const operation = "GitWorkflowService.listRefs";
      const handle = yield* detectCommand(operation, input.cwd);
      if (!handle) return nonRepositoryListRefs();
      return yield* route(
        handle,
        operation,
        () => git.listRefs(input),
        (ops) => ops.listRefs?.(input),
      );
    }),
    fetchRefs: Effect.fn("GitWorkflowService.fetchRefs")(function* (input) {
      const operation = "GitWorkflowService.fetchRefs";
      const handle = yield* resolveCommand(operation, input.cwd);
      // Git fetches its whole remote in the background, so it has no fetch by prefix.
      if (handle.kind === GIT_VCS_KIND)
        return yield* new GitCommandError({
          operation,
          command: "fetchRefs",
          cwd: input.cwd,
          detail: "Git fetches every remote branch in the background.",
        });
      yield* fetchRefsByPrefix(handle, input);
    }),
    refPicked: Effect.fn("GitWorkflowService.refPicked")(function* (input) {
      const handle = yield* detectCommand("GitWorkflowService.refPicked", input.cwd);
      if (handle) yield* notePick(handle, input.refName);
    }),
    createWorktree: Effect.fn("GitWorkflowService.createWorktree")(function* (input, options) {
      const operation = "GitWorkflowService.createWorktree";
      const handle = yield* resolveCommand(operation, input.cwd);
      return yield* route(
        handle,
        operation,
        () => gitManager.createWorktree(input, options),
        (ops) => {
          const created = ops.createWorktree?.(input);
          const onMissing = options?.onMissingProjectFolder;
          const { removeWorktree: remove, status } = ops;
          if (!created || !onMissing || !remove || !status || input.newRefName === undefined)
            return created;
          // As for Git: a checkout without the project's folder lets the launch ask what to do,
          // and it stays the one made here, without local work, until the answer.
          return created.pipe(
            Effect.tap((result) => {
              if (result.worktree.projectPath !== null) return Effect.void;
              const root = result.worktree.path;
              return Effect.gen(function* () {
                const initial = yield* status({ cwd: root });
                const changed = new GitCommandError({
                  operation: "GitWorkflowService.pendingWorktree",
                  cwd: root,
                  command: "worktree",
                  detail:
                    "The checkout contains local work or no longer matches the checkout created for this thread.",
                });
                const unchanged = status({ cwd: root }).pipe(
                  Effect.filterOrFail(
                    (now) =>
                      now.refName === initial.refName && now.aheadCount === initial.aheadCount,
                    () => changed,
                  ),
                );
                const discard = Effect.fn("GitWorkflowService.discardPendingWorktree")(function* (
                  ownedBranch: string,
                ) {
                  const now = yield* unchanged;
                  if (now.workingTree.files.length > 0) return yield* changed;
                  yield* remove({ cwd: input.cwd, path: root, force: true, keepRef: false });
                  // A plugin cannot delete a branch; one it keeps would be created again.
                  const names = yield* driverRefNames(ops, input.cwd, true) ?? Effect.succeed([]);
                  if (names.includes(ownedBranch))
                    return yield* new GitCommandError({
                      operation: "GitWorkflowService.discardPendingWorktree",
                      cwd: input.cwd,
                      command: "worktree",
                      detail: `${handle.driver.capabilities?.kind ?? "The VCS plugin"} keeps the branch ${ownedBranch} after removing its checkout. Delete the branch, or launch again from a base that has the project's folder.`,
                    });
                });
                yield* onMissing({
                  root,
                  relativePath: path.relative(handle.repository.rootPath, input.cwd),
                  verify: Effect.asVoid(unchanged),
                  discard,
                });
              });
            }),
          );
        },
      ).pipe(
        // A worktree's base is a branch used for work, however it was chosen.
        // The plugin starts the worktree from `baseRefName` when one is given.
        Effect.tap(() => notePickInBackground(handle, input.baseRefName ?? input.refName)),
      );
    }),
    listWorktrees: Effect.fn("GitWorkflowService.listWorktrees")(function (cwd) {
      return listWorktrees(cwd);
    }),
    listWorktreeRefs: Effect.fn("GitWorkflowService.listWorktreeRefs")(function* (cwd) {
      const operation = "GitWorkflowService.listWorktreeRefs";
      const handle = yield* resolveCommand(operation, cwd);
      const list =
        handle.kind === GIT_VCS_KIND ? undefined : handle.driver.workflow?.listWorktreeRefs;
      if (list === undefined)
        return yield* new VcsUnsupportedOperationError({
          operation,
          kind: handle.kind,
          detail: "The selected VCS driver does not list the ref of each worktree.",
        });
      return yield* list({ cwd });
    }),
    updateWorktreeSubmodules: Effect.fn("GitWorkflowService.updateWorktreeSubmodules")(
      function (input) {
        return routeCommand("GitWorkflowService.updateWorktreeSubmodules", input.cwd, () =>
          gitManager.updateWorktreeSubmodules(input),
        );
      },
    ),
    listLocalBranchNames: Effect.fn("GitWorkflowService.listLocalBranchNames")(function (cwd) {
      return routeCommand(
        "GitWorkflowService.listLocalBranchNames",
        cwd,
        () => git.listLocalBranchNames(cwd),
        (ops) => driverRefNames(ops, cwd, true)?.pipe(Effect.map((names) => [...names])),
      );
    }),
    fetchRemote: Effect.fn("GitWorkflowService.fetchRemote")(function (input) {
      return routeCommand("GitWorkflowService.fetchRemote", input.cwd, () =>
        git.fetchRemote(input),
      );
    }),
    remoteExists: Effect.fn("GitWorkflowService.remoteExists")(function (input) {
      return routeCommand("GitWorkflowService.remoteExists", input.cwd, () =>
        git.remoteExists(input),
      );
    }),
    remoteBranchExists: Effect.fn("GitWorkflowService.remoteBranchExists")(function (input) {
      return routeCommand("GitWorkflowService.remoteBranchExists", input.cwd, () =>
        git.remoteBranchExists(input),
      );
    }),
    resolvePrimaryRemoteName: Effect.fn("GitWorkflowService.resolvePrimaryRemoteName")(
      function (cwd) {
        return routeCommand("GitWorkflowService.resolvePrimaryRemoteName", cwd, () =>
          git.resolvePrimaryRemoteName(cwd),
        );
      },
    ),
    resolvePublishedBranchRef: Effect.fn("GitWorkflowService.resolvePublishedBranchRef")(
      function (cwd, branch) {
        return routeCommand(
          "GitWorkflowService.resolvePublishedBranchRef",
          cwd,
          () => git.resolvePublishedBranchRef(cwd, branch),
          // A driver names no remote-tracking refs: recovery starts a lost branch from its base.
          () => Effect.succeed(null),
        );
      },
    ),
    resolveRemoteTrackingCommit: Effect.fn("GitWorkflowService.resolveRemoteTrackingCommit")(
      function (input) {
        return routeCommand("GitWorkflowService.resolveRemoteTrackingCommit", input.cwd, () =>
          git.resolveRemoteTrackingCommit(input),
        );
      },
    ),
    resolveWorktreeBaseRemote: Effect.fn("GitWorkflowService.resolveWorktreeBaseRemote")(
      function (input) {
        return routeCommand(
          "GitWorkflowService.resolveWorktreeBaseRemote",
          input.cwd,
          () => git.resolveWorktreeBaseRemote(input),
          // A driver's createWorktree starts from the base it is given; only a plugin with
          // `fetchBase` has something to fetch first.
          (ops) =>
            Effect.succeed(
              ops.fetchWorktreeBase === undefined
                ? null
                : { remoteName: "remote", branchName: input.refName },
            ),
        );
      },
    ),
    fetchWorktreeBaseCommit: Effect.fn("GitWorkflowService.fetchWorktreeBaseCommit")(
      function (input) {
        const operation = "GitWorkflowService.fetchWorktreeBaseCommit";
        return resolveCommand(operation, input.cwd).pipe(
          Effect.flatMap((handle) =>
            route(
              handle,
              operation,
              () => git.fetchWorktreeBaseCommit(input),
              (ops) =>
                ops.fetchWorktreeBase === undefined
                  ? Effect.succeed(null)
                  : marksFetch(
                      handle,
                      ops.fetchWorktreeBase({ cwd: input.cwd, refName: input.refName }),
                    ).pipe(
                      Effect.map(({ baseRef }) => ({
                        commitSha: baseRef,
                        remoteRefName: baseRef,
                        baseRefName: baseRef,
                      })),
                    ),
            ),
          ),
        );
      },
    ),
    resolveDefaultBranchName: Effect.fn("GitWorkflowService.resolveDefaultBranchName")(
      function (cwd, remoteName) {
        return routeCommand(
          "GitWorkflowService.resolveDefaultBranchName",
          cwd,
          () => git.resolveDefaultBranchName(cwd, remoteName),
          () => Effect.succeed(null),
        );
      },
    ),
    removeWorktree: Effect.fn("GitWorkflowService.removeWorktree")(function* (input) {
      const operation = "GitWorkflowService.removeWorktree";
      // Atelier fork: only a VCS plugin's checkout is removed under `onlyIfUnchanged`, and Git
      // holds none of it: a folder that turned into Git's since it was looked at stays.
      const removeWithGit = () =>
        input.onlyIfUnchanged === undefined
          ? git.removeWorktree(input)
          : Effect.fail(
              new GitCommandError({
                operation,
                cwd: input.cwd,
                command: "worktree",
                detail: `${input.path} is no longer a VCS plugin's checkout.`,
              }),
            );
      // A bare project has no work tree to resolve; Git checks the worktree belongs to `cwd`.
      const handle = registry.hasAdditionalDrivers
        ? yield* detectCommand(operation, input.cwd)
        : null;
      if (!handle) {
        // Atelier fork: a checkout an installed plugin marks has no driver while that plugin is
        // off. Git is not asked instead: forced, it would skip the plugin's own removal checks.
        const marked = yield* pluginMarksBeforeGit(
          fileSystem,
          path,
          path.resolve(input.cwd, input.path),
          plugins?.installedMarkers() ?? [],
        );
        if (marked)
          return yield* new VcsUnsupportedOperationError({
            operation,
            kind: VcsDriverKind.make("unknown"),
            detail: `${input.path} is a checkout of a VCS plugin that is off or unavailable.`,
          });
        return yield* removeWithGit();
      }
      return yield* route(handle, operation, removeWithGit, (ops) => ops.removeWorktree?.(input));
    }),
    pruneWorktrees: Effect.fn("GitWorkflowService.pruneWorktrees")(function (input) {
      return routeCommand(
        "GitWorkflowService.pruneWorktrees",
        input.cwd,
        () => git.pruneWorktrees(input),
        (ops) => ops.pruneWorktrees?.(input),
      );
    }),
    deleteLocalBranch: Effect.fn("GitWorkflowService.deleteLocalBranch")(function (input) {
      return routeCommand("GitWorkflowService.deleteLocalBranch", input.cwd, () =>
        git.deleteLocalBranch(input),
      );
    }),
    createRef: Effect.fn("GitWorkflowService.createRef")(function* (input) {
      const operation = "GitWorkflowService.createRef";
      const handle = yield* resolveCommand(operation, input.cwd);
      const create = route(
        handle,
        operation,
        () => git.createRef(input),
        (ops) => ops.createRef?.(input),
      );
      return yield* input.switchRef
        ? withCheckoutLease(handle.repository.rootPath, create)
        : create;
    }),
    switchRef: Effect.fn("GitWorkflowService.switchRef")(function* (input) {
      const operation = "GitWorkflowService.switchRef";
      const handle = yield* resolveCommand(operation, input.cwd);
      return yield* withCheckoutLease(
        handle.repository.rootPath,
        route(
          handle,
          operation,
          () => Effect.scoped(git.switchRef(input)),
          (ops) => ops.switchRef?.(input),
        ),
      ).pipe(Effect.tap(() => notePickInBackground(handle, input.refName)));
    }),
    renameBranch: Effect.fn("GitWorkflowService.renameBranch")(function* (input) {
      const operation = "GitWorkflowService.renameBranch";
      return yield* route(
        yield* resolveWorkflow(operation, input.cwd),
        operation,
        () => git.renameBranch(input),
        (ops) => ops.renameBranch?.(input),
      );
    }),
    canRenameBranch: Effect.fn("GitWorkflowService.canRenameBranch")(function (cwd) {
      return registry.detect({ cwd }).pipe(
        Effect.map((handle) =>
          handle === null
            ? false
            : handle.kind === GIT_VCS_KIND || handle.driver.workflow?.renameBranch !== undefined,
        ),
        Effect.orElseSucceed(() => false),
      );
    }),
  });
});

/** @public */
export const make = Effect.gen(function* () {
  const gitManager = yield* GitManager.GitManager;
  return yield* makeWithGitManager(gitManager);
});

export const layer = Layer.effect(GitWorkflowService, make);

/**
 * Git-only workflow layer backed directly by `GitVcsDriver` without requiring `GitManager`
 * (pull-request / stacked-action operations fail if called).
 */
export const layerGitOnly = Layer.effect(
  GitWorkflowService,
  Effect.gen(function* () {
    const git = yield* GitVcsDriver.GitVcsDriver;
    const unsupported = (op: string) => Effect.die(`GitWorkflowService.layerGitOnly: ${op}`);
    return yield* makeWithGitManager({
      status: () => unsupported("status"),
      localStatus: () => unsupported("localStatus"),
      remoteStatus: () => unsupported("remoteStatus"),
      invalidateLocalStatus: () => Effect.void,
      invalidateRemoteStatus: () => Effect.void,
      invalidateStatus: () => Effect.void,
      resolvePullRequest: () => unsupported("resolvePullRequest"),
      preparePullRequestThread: () => unsupported("preparePullRequestThread"),
      runStackedAction: () => unsupported("runStackedAction"),
      createWorktree: (input, options) => git.createWorktree(input, options),
      updateWorktreeSubmodules: (input) => git.updateWorktreeSubmodules(input.worktreePath),
      writeCommitMessage: () => unsupported("writeCommitMessage"),
      writePullRequestContent: () => unsupported("writePullRequestContent"),
      notePullRequestState: () => Effect.void,
    });
  }),
);

import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";

import type {
  GitCommandError,
  GitRunStackedActionInput,
  GitRunStackedActionResult,
  ReviewBranchCommitsInput,
  ReviewBranchCommitsResult,
  ReviewDiffFileContentsInput,
  ReviewDiffFileContentsResult,
  ReviewDiffPreviewInput,
  ReviewDiffPreviewResult,
  VcsCreateRefInput,
  VcsCreateRefResult,
  VcsCreateWorktreeInput,
  VcsCreateWorktreeResult,
  VcsDriverCapabilities,
  VcsError,
  VcsListRefsInput,
  VcsListRefsResult,
  VcsPullInput,
  VcsPullResult,
  VcsRemoveWorktreeInput,
  VcsStatusInput,
  VcsStatusResult,
  VcsSwitchRefInput,
  VcsSwitchRefResult,
  VcsInitInput,
  VcsListRemotesResult,
  VcsListWorkspaceFilesResult,
  VcsRepositoryIdentity,
} from "@t3tools/contracts";
import { CheckpointRef } from "@t3tools/contracts";
import * as VcsProcess from "./VcsProcess.ts";

export const CHECKPOINT_REFS_PREFIX = "refs/t3/orchestration-v2/checkpoints";

export interface VcsCaptureCheckpointInput {
  readonly cwd: string;
  readonly checkpointRef: CheckpointRef;
  /** The checkpoint this one follows, so a turn that switched branches starts where it landed. */
  readonly previousCheckpointRef?: CheckpointRef;
  /** Folders below `cwd` (relative, `/`-separated) that other checkpoints own, such as nested clones. */
  readonly excludePaths?: ReadonlyArray<string>;
}

/**
 * A turn's range as its capture found it, so summarizing it need not ask Git again. Commits, not
 * refs: a later capture cannot move them.
 */
export interface VcsCheckpointRange {
  /** Where the turn started: the previous checkpoint, or its turn start after a branch switch. */
  readonly from: string;
  /** The checkpoint just captured. */
  readonly to: string;
  /** `from`'s commit time, in epoch seconds. */
  readonly fromCapturedAt: string;
  /** The HEAD `from` and `to` recorded as first parent; empty for none. */
  readonly startHead: string;
  readonly endHead: string;
  /** `to` holds the same files as `from`, so the turn changed nothing. */
  readonly unchanged: boolean;
}

export interface VcsCaptureHeadCheckpointInput {
  readonly cwd: string;
  readonly checkpointRef: CheckpointRef;
  /** A commit `resolveCleanHead` returned for this folder. */
  readonly head: string;
  /**
   * When the folder was seen clean, in epoch seconds, if that was earlier than now. Commits made
   * after a checkpoint count as the turn's own work, so a late snapshot must not postdate them.
   */
  readonly seenAt?: number;
}

export interface VcsRestoreCheckpointInput {
  readonly cwd: string;
  readonly checkpointRef: CheckpointRef;
  readonly fallbackToHead?: boolean;
  /** Folders below `cwd` the restore leaves as they are, as in a capture. */
  readonly excludePaths?: ReadonlyArray<string>;
}

export const CHECKPOINT_DIFF_MAX_OUTPUT_BYTES = 10_000_000;

export interface VcsDiffCheckpointsInput {
  readonly cwd: string;
  readonly fromCheckpointRef: CheckpointRef;
  readonly toCheckpointRef: CheckpointRef;
  readonly fallbackFromToHead?: boolean;
  readonly ignoreWhitespace: boolean;
  readonly format?: "patch" | "numstat";
  /** Maximum bytes collected from the diff command. */
  readonly maxOutputBytes?: number;
  /** An empty list yields an empty diff. */
  readonly filePaths?: ReadonlyArray<string>;
  /** Folders below `cwd` left out of the diff, as in a capture. */
  readonly excludePaths?: ReadonlyArray<string>;
  /** The refs' range as their capture returned it; the refs are then not read. */
  readonly range?: VcsCheckpointRange;
}

export interface VcsListAuthoredPathsInput {
  readonly cwd: string;
  readonly fromCheckpointRef: CheckpointRef;
  readonly toCheckpointRef: CheckpointRef;
  /** The refs' range as their capture returned it; the refs are then not read. */
  readonly range?: VcsCheckpointRange;
}

export interface VcsDeleteCheckpointRefsInput {
  readonly cwd: string;
  readonly checkpointRefs: ReadonlyArray<CheckpointRef>;
}

export interface VcsCheckpointOps {
  /**
   * The range from `previousCheckpointRef`, or null when there is none to compare with.
   * Atelier fork: undefined from a driver that compares nothing as it captures; the caller then
   * reads the previous checkpoint by its ref.
   */
  readonly captureCheckpoint: (
    input: VcsCaptureCheckpointInput,
  ) => Effect.Effect<VcsCheckpointRange | null | undefined, VcsError>;
  /**
   * HEAD's commit when the folder matches it exactly: nothing staged, modified or untracked.
   * Null otherwise. One status, where a capture stages the whole worktree.
   */
  readonly resolveCleanHead: (cwd: string) => Effect.Effect<string | null, VcsError>;
  /** Snapshots a folder that was clean at `head` from that commit, without reading its files. */
  readonly captureHeadCheckpoint: (
    input: VcsCaptureHeadCheckpointInput,
  ) => Effect.Effect<void, VcsError>;
  readonly hasCheckpointRef: (
    input: Omit<VcsRestoreCheckpointInput, "fallbackToHead">,
  ) => Effect.Effect<boolean, VcsError>;
  /**
   * Names `fromCheckpointRef`'s commit `toCheckpointRef` too, keeping an existing one. False, copying
   * nothing, when the source is absent or the folder holds populated submodules (their own refs).
   */
  readonly copyCheckpointRef: (
    input: Omit<VcsListAuthoredPathsInput, "range">,
  ) => Effect.Effect<boolean, VcsError>;
  /**
   * Names `fromCheckpointRef`'s commit `toCheckpointRef` too when a capture of the folder would
   * record the files that commit holds, for the price of one status instead of staging them all.
   * False, copying nothing, when a file, HEAD or a submodule changed, or when that cannot be told
   * without a capture.
   */
  readonly copyCheckpointRefIfUnchanged: (
    input: Omit<VcsListAuthoredPathsInput, "range"> & {
      /** Folders below `cwd` left out, as in a capture. */
      readonly excludePaths?: ReadonlyArray<string>;
    },
  ) => Effect.Effect<boolean, VcsError>;
  readonly restoreCheckpoint: (
    input: VcsRestoreCheckpointInput,
  ) => Effect.Effect<boolean, VcsError>;
  /**
   * Atelier fork: whether a restore would succeed now; `hasCheckpointRef` when absent. A refusal
   * with a reason for the user fails with `VcsUnsupportedOperationError`.
   */
  readonly verifyRestorable?: (
    input: Omit<VcsRestoreCheckpointInput, "fallbackToHead">,
  ) => Effect.Effect<boolean, VcsError>;
  readonly diffCheckpoints: (input: VcsDiffCheckpointsInput) => Effect.Effect<string, VcsError>;
  readonly listAuthoredPaths: (
    input: VcsListAuthoredPathsInput,
  ) => Effect.Effect<ReadonlySet<string> | null, VcsError>;
  readonly deleteCheckpointRefs: (
    input: VcsDeleteCheckpointRefsInput,
  ) => Effect.Effect<void, VcsError>;
}

type WorkflowOperation<Input, Output> = (input: Input) => Effect.Effect<Output, GitCommandError>;

/** What cleanup found in a checkout, for a driver to find again right before it removes it. */
export interface UnchangedCheckout {
  /** The branch it is on. */
  readonly refName: string | null;
  /** Every file its status listed: one listed since, such as a repository moved in, stays. */
  readonly files?: ReadonlyArray<string>;
}

/**
 * Atelier fork: with `onlyIfUnchanged`, a VCS plugin's driver looks at the checkout once more
 * right before it removes it, and refuses when it is on another branch, has a commit that is not
 * pushed, or has a changed file that is not untracked. `force` then lets only untracked files go.
 */
export type RemoveWorktreeRequest = VcsRemoveWorktreeInput & {
  readonly onlyIfUnchanged?: UnchangedCheckout;
};

/** Atelier fork: one entry of a VCS plugin's worktree list. */
export interface WorktreeRef {
  readonly path: string;
  readonly ref?: string;
}

/**
 * Atelier fork: a VCS plugin's driver serves the branch picker and the diff panel from a list it
 * shares for a while; `live` reads afresh, for checks that decide what to change or remove.
 */
export type ListRefsRequest = VcsListRefsInput & { readonly live?: boolean };

export interface VcsWorkflowOps {
  readonly status?: WorkflowOperation<VcsStatusInput, VcsStatusResult>;
  /** Atelier fork: the checked-out branch alone, null when detached; `status` when absent. */
  readonly readHead?: WorkflowOperation<VcsStatusInput, string | null>;
  readonly listRefs?: WorkflowOperation<ListRefsRequest, VcsListRefsResult>;
  readonly createWorktree?: WorkflowOperation<VcsCreateWorktreeInput, VcsCreateWorktreeResult>;
  readonly removeWorktree?: WorkflowOperation<RemoveWorktreeRequest, void>;
  readonly listWorktrees?: WorkflowOperation<VcsStatusInput, ReadonlyArray<string>>;
  /** Atelier fork: every worktree entry read afresh, with the ref it names when it names one. */
  readonly listWorktreeRefs?: WorkflowOperation<VcsStatusInput, ReadonlyArray<WorktreeRef>>;
  /** Uncommitted changes as a Git-format patch, to write a commit message from. */
  readonly workingDiff?: WorkflowOperation<
    { readonly cwd: string; readonly filePaths?: ReadonlyArray<string> | undefined },
    string
  >;
  /** Recent commit subjects, newest first, for the style of written commit messages. */
  readonly recentCommitSubjects?: WorkflowOperation<
    { readonly cwd: string },
    ReadonlyArray<string>
  >;
  /** Starts a branch from the checkout and switches to it, keeping uncommitted changes. */
  readonly createBranch?: WorkflowOperation<
    { readonly cwd: string; readonly refName: string },
    void
  >;
  /**
   * Atelier fork: switches the checkout to branch `refName`, starting it from `baseRef` first when
   * there is none.
   */
  readonly checkoutBranch?: WorkflowOperation<
    { readonly cwd: string; readonly refName: string; readonly baseRef: string },
    void
  >;
  /**
   * Atelier fork: renames a branch. Unless `exactName`, a taken name gets a free variant; the
   * name it took is returned.
   */
  readonly renameBranch?: WorkflowOperation<
    {
      readonly cwd: string;
      readonly oldBranch: string;
      readonly newBranch: string;
      readonly exactName?: boolean;
    },
    { readonly branch: string }
  >;
  /**
   * Atelier fork: brings a branch up to date from the remote without touching the checkout, and
   * returns the ref or revision a worktree should start from.
   */
  readonly fetchWorktreeBase?: WorkflowOperation<
    { readonly cwd: string; readonly refName: string },
    { readonly baseRef: string }
  >;
  /** Atelier fork: brings the branches the VCS picks up to date from the remote, in the background. */
  readonly fetchRemote?: WorkflowOperation<{ readonly cwd: string }, void>;
  /**
   * Atelier fork: brings remote branches whose names start with `refPrefix` into the ref list.
   * Returns the remote branches that were not listed before, when the driver can forget them,
   * and the command's failure, which can come after it brought some.
   */
  readonly fetchRefs?: WorkflowOperation<
    { readonly cwd: string; readonly refPrefix: string },
    { readonly brought: ReadonlyArray<string>; readonly failure?: GitCommandError }
  >;
  /** Atelier fork: forgets fetched remote branches without touching the server or the checkout. */
  readonly forgetRefs?: WorkflowOperation<
    { readonly cwd: string; readonly refNames: ReadonlyArray<string> },
    void
  >;
  /**
   * Atelier fork: renames a file or folder in the checkout. Paths are absolute, and the new one
   * is in the same folder.
   */
  readonly renamePath?: WorkflowOperation<
    { readonly cwd: string; readonly oldPath: string; readonly newPath: string },
    void
  >;
  /** Forgets worktrees whose folder is gone, before one is created at the same path again. */
  readonly pruneWorktrees?: WorkflowOperation<{ readonly cwd: string }, void>;
  readonly commit?: WorkflowOperation<
    Pick<GitRunStackedActionInput, "cwd" | "filePaths" | "commitMessage">,
    GitRunStackedActionResult["commit"]
  >;
  readonly push?: WorkflowOperation<VcsStatusInput, GitRunStackedActionResult["push"]>;
  readonly pull?: WorkflowOperation<VcsPullInput, VcsPullResult>;
  readonly createRef?: WorkflowOperation<VcsCreateRefInput, VcsCreateRefResult>;
  readonly switchRef?: WorkflowOperation<VcsSwitchRefInput, VcsSwitchRefResult>;
}

/**
 * Atelier fork: what a VCS plugin's working copy changed, for search in a repository whose tree
 * is never walked. Paths are relative to `root`; deleted ones may still be listed.
 */
export interface VcsLocalChanges {
  readonly root: string;
  readonly paths: ReadonlyArray<string>;
  /** Whether the paths include what the branch's commits changed, not only uncommitted edits. */
  readonly includesCommits: boolean;
}

/** Atelier fork: the diff panel's working-tree, branch and commit views, for a VCS plugin. */
export interface VcsReviewOps {
  readonly getBranchCommits: (
    input: ReviewBranchCommitsInput,
  ) => Effect.Effect<ReviewBranchCommitsResult, GitCommandError>;
  readonly getDiffPreview: (
    input: ReviewDiffPreviewInput,
  ) => Effect.Effect<ReviewDiffPreviewResult, GitCommandError>;
  /** The whole file before and after, so the panel can show the unchanged lines too. */
  readonly getDiffFileContents: (
    input: ReviewDiffFileContentsInput,
  ) => Effect.Effect<ReviewDiffFileContentsResult, GitCommandError>;
}

export class VcsDriver extends Context.Service<
  VcsDriver,
  {
    readonly workflow?: VcsWorkflowOps;
    readonly review?: VcsReviewOps;
    readonly capabilities?: VcsDriverCapabilities;
    readonly execute: (
      input: Omit<VcsProcess.VcsProcessInput, "command">,
    ) => Effect.Effect<VcsProcess.VcsProcessOutput, VcsError>;
    readonly checkpoints: VcsCheckpointOps;
    readonly detectRepository: (
      cwd: string,
    ) => Effect.Effect<VcsRepositoryIdentity | null, VcsError>;
    readonly isInsideWorkTree: (cwd: string) => Effect.Effect<boolean, VcsError>;
    readonly listWorkspaceFiles: (
      cwd: string,
    ) => Effect.Effect<VcsListWorkspaceFilesResult, VcsError>;
    readonly listRemotes: (cwd: string) => Effect.Effect<VcsListRemotesResult, VcsError>;
    readonly filterIgnoredPaths: (
      cwd: string,
      relativePaths: ReadonlyArray<string>,
    ) => Effect.Effect<ReadonlyArray<string>, VcsError>;
    readonly initRepository: (input: VcsInitInput) => Effect.Effect<void, VcsError>;
    /** Atelier fork: a VCS plugin's changed files, for search; drivers whose tree is walked leave it out. */
    readonly listLocalChanges?: (cwd: string) => Effect.Effect<VcsLocalChanges, GitCommandError>;
  }
>()("t3/vcs/VcsDriver") {}

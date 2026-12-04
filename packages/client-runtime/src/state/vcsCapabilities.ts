import {
  GIT_VCS_KIND,
  VCS_FETCH_REFS_PREFIX_MAX_LENGTH,
  type GitStackedAction,
  type VcsStatusLocalResult,
} from "@t3tools/contracts";

// Atelier fork: a VCS plugin's driver reports what it can do in `status.capabilities`. Clients
// hide what it cannot. Servers that omit capabilities keep the Git UI unchanged.

export type VcsCapability =
  | "commit"
  | "push"
  | "pullRequest"
  | "pullRequestCheckout"
  | "worktree"
  | "reviewDiff"
  | "workingTreeDiff"
  | "diffBranch"
  | "diffCommit"
  | "featureBranch"
  | "publish"
  | "pull"
  | "switchRef"
  | "partialCommit"
  | "startFromRemote"
  | "fetchRefs"
  | "forgetRefs";

type CapabilityStatus = Pick<VcsStatusLocalResult, "capabilities"> | null | undefined;
type Capabilities = NonNullable<VcsStatusLocalResult["capabilities"]>;

const offersReviewSource = (
  capabilities: Capabilities,
  source: NonNullable<Capabilities["reviewSources"]>[number],
) => capabilities.reviewSources?.includes(source) ?? capabilities.supportsReviewDiff;

export function vcsAllows(status: CapabilityStatus, capability: VcsCapability): boolean {
  const capabilities = status?.capabilities;
  // Git fetches every remote branch in the background, so only a plugin fetches by prefix.
  if (capabilities === undefined) return capability !== "fetchRefs" && capability !== "forgetRefs";
  switch (capability) {
    case "commit":
      return capabilities.supportsCommit;
    case "push":
      return capabilities.supportsPush;
    // Creating a change request needs a host that can: Git's own unless it is a host plugin
    // without the command, or a host plugin serving a VCS plugin's repository. A branch that is
    // pushed already needs no push, so a VCS plugin without one can still open its change request.
    case "pullRequest":
      return capabilities.kind === GIT_VCS_KIND
        ? capabilities.supportsPush && capabilities.supportsChangeRequests !== false
        : capabilities.supportsChangeRequests === true;
    // Checking a change request out reads it from the host: Git's own, or a host plugin that
    // reads one by number, in a VCS that can fetch its branch.
    case "pullRequestCheckout":
      return vcsChangeRequestCheckoutModes(status).length > 0;
    case "worktree":
      return capabilities.supportsWorktrees;
    // Any of the diff panel's uncommitted, branch and commit views.
    case "reviewDiff":
      return capabilities.supportsReviewDiff || (capabilities.reviewSources?.length ?? 0) > 0;
    case "workingTreeDiff":
      return offersReviewSource(capabilities, "working-tree");
    case "diffBranch":
      return offersReviewSource(capabilities, "branch-range");
    case "diffCommit":
      return offersReviewSource(capabilities, "commit");
    // "Commit on a new branch": Git, or a plugin that can start a branch from the checkout.
    case "featureBranch":
      return capabilities.kind === GIT_VCS_KIND || capabilities.supportsCreateBranch === true;
    // Publishing creates a Git remote; switching and creating refs go through Git.
    case "publish":
    case "switchRef":
      return capabilities.kind === GIT_VCS_KIND;
    case "pull":
      return capabilities.kind === GIT_VCS_KIND || capabilities.supportsPull === true;
    // Starting a worktree from the remote fetches its base first.
    case "startFromRemote":
      return capabilities.kind === GIT_VCS_KIND || capabilities.supportsFetchBase === true;
    case "fetchRefs":
      return capabilities.supportsFetchRefs === true;
    // The plugin forgets what a fetch by prefix brought once the user picks one of its branches.
    case "forgetRefs":
      return capabilities.supportsForgetRefs === true;
    // A plugin whose commit takes no file list commits every change.
    case "partialCommit":
      return capabilities.supportsPartialCommit !== false;
  }
}

/** Where the repository's change requests can be checked out for a thread. */
export function vcsChangeRequestCheckoutModes(
  status: CapabilityStatus,
): ReadonlyArray<"local" | "worktree"> {
  const capabilities = status?.capabilities;
  if (capabilities === undefined) return ["local", "worktree"];
  return (
    capabilities.changeRequestCheckout ??
    (capabilities.kind === GIT_VCS_KIND && capabilities.supportsPush ? ["local", "worktree"] : [])
  );
}

/**
 * The prefix a ref picker offers to fetch branches by, from its search text: none when the VCS
 * cannot, when a CLI could take the text for an option, or when the server would refuse it.
 */
export function vcsFetchRefsPrefix(status: CapabilityStatus, query: string): string | null {
  const prefix = query.trim();
  return vcsAllows(status, "fetchRefs") &&
    prefix.length > 0 &&
    prefix.length <= VCS_FETCH_REFS_PREFIX_MAX_LENGTH &&
    !prefix.startsWith("-")
    ? prefix
    : null;
}

/** Whether the diff panel can show the unchanged lines around a change in this view. */
export function vcsExpandsDiffContext(
  status: CapabilityStatus,
  source: {
    readonly kind: NonNullable<Capabilities["reviewSources"]>[number];
    readonly baseRef: string | null;
  },
): boolean {
  // Until the repository's status arrives, its VCS is unknown: a plugin may not offer it.
  if (status == null) return false;
  const capabilities = status.capabilities;
  if (capabilities !== undefined && capabilities.kind !== GIT_VCS_KIND) {
    // A plugin's branch view without a base shows the uncommitted changes.
    const view =
      source.kind === "branch-range" && source.baseRef === null ? "working-tree" : source.kind;
    if (!(capabilities.expandableReviewSources?.includes(view) ?? false)) return false;
  }
  // A commit's unchanged lines are read at its parent.
  return source.kind !== "commit" || source.baseRef !== null;
}

/** Drops menu items the repository's VCS cannot run. */
export function limitGitMenuItems<
  Item extends { readonly id: "commit" | "push" | "pr"; readonly kind?: string },
>(items: ReadonlyArray<Item>, status: CapabilityStatus): Item[] {
  return items.filter(
    (item) =>
      // Viewing a change request that exists needs no host that can create one.
      item.kind === "open_pr" || vcsAllows(status, item.id === "pr" ? "pullRequest" : item.id),
  );
}

/** What each action falls back to when the VCS lacks a step of it, strongest first. */
const FALLBACKS: Readonly<Record<GitStackedAction, ReadonlyArray<GitStackedAction>>> = {
  commit: ["commit"],
  push: ["push"],
  commit_push: ["commit_push", "commit"],
  commit_push_pr: ["commit_push_pr", "commit_push", "commit"],
  create_pr: ["create_pr", "push"],
};

const runs = (status: CapabilityStatus, action: GitStackedAction) => {
  switch (action) {
    case "commit":
      return vcsAllows(status, "commit");
    case "push":
      return vcsAllows(status, "push");
    case "commit_push":
      return vcsAllows(status, "commit") && vcsAllows(status, "push");
    // Commits made by the action are not pushed yet, so this one always pushes.
    case "commit_push_pr":
      return (
        vcsAllows(status, "commit") && vcsAllows(status, "push") && vcsAllows(status, "pullRequest")
      );
    case "create_pr":
      return vcsAllows(status, "pullRequest");
  }
};

/**
 * Narrows a quick action to what the VCS supports: a commit, push and PR becomes a commit and
 * push, or a commit; an action the VCS cannot run at all becomes a disabled hint.
 */
export function limitGitQuickAction<
  Action extends {
    readonly label: string;
    readonly disabled: boolean;
    readonly kind: string;
    readonly action?: GitStackedAction;
    readonly hint?: string;
  },
>(
  quick: Action,
  status: CapabilityStatus,
  copy: {
    readonly labels: Readonly<Record<"commit" | "push" | "commit_push", string>>;
    readonly unsupportedHint: string;
  },
): Action {
  if (status?.capabilities === undefined) return quick;
  const unsupported = { ...quick, disabled: true, kind: "show_hint", hint: copy.unsupportedHint };
  if (quick.kind === "open_publish") return vcsAllows(status, "publish") ? quick : unsupported;
  if (quick.kind === "run_pull") return vcsAllows(status, "pull") ? quick : unsupported;
  if (quick.kind !== "run_action" || quick.action === undefined) return quick;
  const fallback = FALLBACKS[quick.action].find((action) => runs(status, action));
  if (fallback === undefined) return unsupported;
  if (fallback === quick.action) return quick;
  // Only a commit, a push, or both are left once a step drops out.
  const label = copy.labels[fallback as "commit" | "push" | "commit_push"];
  return { ...quick, action: fallback, label };
}

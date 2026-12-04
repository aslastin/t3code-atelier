import { VcsDriverKind, type VcsDriverCapabilities } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  limitGitMenuItems,
  limitGitQuickAction,
  vcsAllows,
  vcsChangeRequestCheckoutModes,
  vcsExpandsDiffContext,
  vcsFetchRefsPrefix,
} from "./vcsCapabilities.ts";

const plugin = (overrides: Partial<VcsDriverCapabilities> = {}) => ({
  capabilities: {
    kind: VcsDriverKind.make("kite"),
    supportsWorktrees: false,
    supportsCommit: true,
    supportsPush: false,
    supportsReviewDiff: false,
    supportsSparseCheckout: false,
    supportsBookmarks: false,
    supportsAtomicSnapshot: false,
    supportsPushDefaultRemote: false,
    ignoreClassifier: "git-compatible-fallback" as const,
    ...overrides,
  },
});
const copy = {
  labels: { commit: "Commit", push: "Push", commit_push: "Commit & push" },
  unsupportedHint: "Kite cannot do this here.",
};
const run = (action: "commit" | "push" | "commit_push" | "commit_push_pr" | "create_pr") => ({
  label: action,
  disabled: false,
  kind: "run_action",
  action,
});

describe("vcsCapabilities", () => {
  it("keeps the Git UI when the server omits capabilities", () => {
    expect(vcsAllows({}, "worktree")).toBe(true);
    expect(vcsAllows(null, "pullRequest")).toBe(true);
    expect(limitGitQuickAction(run("commit_push_pr"), {}, copy)).toEqual(run("commit_push_pr"));
  });

  it("hides actions the plugin cannot run", () => {
    const items = [{ id: "commit" as const }, { id: "push" as const }, { id: "pr" as const }];
    expect(limitGitMenuItems(items, plugin())).toEqual([{ id: "commit" }]);
    // A plugin that pushes still has no change request host.
    expect(limitGitMenuItems(items, plugin({ supportsPush: true }))).toEqual([
      { id: "commit" },
      { id: "push" },
    ]);
    expect(vcsAllows(plugin(), "worktree")).toBe(false);
    // A new branch needs Git, or a plugin that can start one.
    expect(vcsAllows(plugin({ supportsPush: true }), "featureBranch")).toBe(false);
    expect(vcsAllows(plugin({ supportsCreateBranch: true }), "featureBranch")).toBe(true);
    expect(vcsAllows(plugin({ kind: VcsDriverKind.make("git") }), "featureBranch")).toBe(true);
  });

  it("offers a change request where a host can create one, and a checkout where it reads one", () => {
    const items = [{ id: "commit" as const }, { id: "push" as const }, { id: "pr" as const }];
    // A host plugin serving the plugin's repository adds change requests, with or without push.
    const served = plugin({ supportsChangeRequests: true });
    expect(limitGitMenuItems(items, served)).toEqual([{ id: "commit" }, { id: "pr" }]);
    // A host that only finds change requests still shows the one it found.
    const view = { id: "pr" as const, kind: "open_pr" };
    expect(limitGitMenuItems([view], plugin({ supportsChangeRequests: false }))).toEqual([view]);
    expect(vcsAllows(served, "pullRequestCheckout")).toBe(false);
    // A host plugin's change request is checked out where the server says it can be.
    const checkout = plugin({ supportsChangeRequests: true, changeRequestCheckout: ["worktree"] });
    expect(vcsAllows(checkout, "pullRequestCheckout")).toBe(true);
    expect(vcsChangeRequestCheckoutModes(checkout)).toEqual(["worktree"]);
    const unread = plugin({ kind: VcsDriverKind.make("git"), supportsPush: true });
    expect(
      vcsAllows(
        { capabilities: { ...unread.capabilities, changeRequestCheckout: [] } },
        "pullRequestCheckout",
      ),
    ).toBe(false);
    // Committing and opening one in a single action still needs the push in between.
    expect(limitGitQuickAction(run("commit_push_pr"), served, copy).action).toBe("commit");
    expect(
      limitGitQuickAction(
        run("commit_push_pr"),
        plugin({ supportsChangeRequests: true, supportsPush: true }),
        copy,
      ).action,
    ).toBe("commit_push_pr");
    // Git's host is a plugin that only finds change requests: none can be created there.
    const git = plugin({ kind: VcsDriverKind.make("git"), supportsPush: true });
    expect(vcsAllows(git, "pullRequest")).toBe(true);
    expect(vcsAllows(git, "pullRequestCheckout")).toBe(true);
    expect(
      vcsAllows(
        { capabilities: { ...git.capabilities, supportsChangeRequests: false } },
        "pullRequest",
      ),
    ).toBe(false);
  });

  it("offers publishing and pulling only where the VCS can", () => {
    const git = plugin({ kind: VcsDriverKind.make("git") });
    const publish = { label: "Publish", disabled: false, kind: "open_publish" };
    const pull = { label: "Pull", disabled: false, kind: "run_pull" };
    // A Git repository with capabilities keeps Publish and Pull.
    expect(limitGitQuickAction(publish, git, copy)).toEqual(publish);
    expect(limitGitQuickAction(pull, git, copy)).toEqual(pull);
    expect(limitGitQuickAction(publish, plugin(), copy)).toMatchObject({ kind: "show_hint" });
    expect(limitGitQuickAction(pull, plugin(), copy)).toMatchObject({ kind: "show_hint" });
    expect(limitGitQuickAction(pull, plugin({ supportsPull: true }), copy)).toEqual(pull);
    expect(vcsAllows(plugin(), "switchRef")).toBe(false);
    expect(vcsAllows(plugin({ supportsPartialCommit: false }), "partialCommit")).toBe(false);
    expect(vcsAllows(plugin(), "partialCommit")).toBe(true);
    expect(vcsAllows(git, "switchRef")).toBe(true);
    // Pulling is not fetching a worktree's base; only `fetchBase` offers Start from remote.
    expect(vcsAllows(plugin({ supportsPull: true }), "startFromRemote")).toBe(false);
    expect(vcsAllows(plugin({ supportsFetchBase: true }), "startFromRemote")).toBe(true);
    expect(vcsAllows(git, "startFromRemote")).toBe(true);
    // Git fetches every remote branch, so only a plugin with `fetchRefs` fetches by prefix.
    const fetching = plugin({ supportsFetchRefs: true });
    expect(vcsFetchRefsPrefix(fetching, "  users/alice/ ")).toBe("users/alice/");
    expect(vcsFetchRefsPrefix(fetching, " ")).toBeNull();
    expect(vcsFetchRefsPrefix(fetching, "-v")).toBeNull();
    expect(vcsFetchRefsPrefix(fetching, "a".repeat(257))).toBeNull();
    expect(vcsFetchRefsPrefix(plugin(), "users/")).toBeNull();
    expect(vcsFetchRefsPrefix(git, "users/")).toBeNull();
    expect(vcsFetchRefsPrefix({}, "users/")).toBeNull();
    // Only a plugin that forgets what its fetches brought needs to hear of picks.
    expect(vcsAllows(plugin({ supportsForgetRefs: true }), "forgetRefs")).toBe(true);
    expect(vcsAllows(plugin(), "forgetRefs")).toBe(false);
    expect(vcsAllows(git, "forgetRefs")).toBe(false);
    expect(vcsAllows({}, "forgetRefs")).toBe(false);
  });

  it("offers each diff panel view only where the plugin declared it", () => {
    const git = plugin({ kind: VcsDriverKind.make("git"), supportsReviewDiff: true });
    // The one flag older clients read stays off unless the plugin has every view.
    const workingTree = plugin({ reviewSources: ["working-tree"] });
    expect(vcsAllows(workingTree, "reviewDiff")).toBe(true);
    expect(vcsAllows(workingTree, "workingTreeDiff")).toBe(true);
    expect(vcsAllows(workingTree, "diffBranch")).toBe(false);
    expect(vcsAllows(workingTree, "diffCommit")).toBe(false);
    expect(vcsAllows(plugin(), "workingTreeDiff")).toBe(false);
    // Git lists no views: it has them all.
    expect(vcsAllows(git, "diffCommit")).toBe(true);
    const uncommitted = { kind: "working-tree", baseRef: null } as const;
    const commit = { kind: "commit", baseRef: "parent" } as const;
    expect(vcsExpandsDiffContext(git, commit)).toBe(true);
    expect(vcsExpandsDiffContext(null, uncommitted)).toBe(false);
    // A server that reports no capabilities is Git.
    expect(vcsExpandsDiffContext({}, uncommitted)).toBe(true);
    expect(vcsExpandsDiffContext(workingTree, uncommitted)).toBe(false);
    const expands = plugin({ expandableReviewSources: ["working-tree", "commit"] });
    expect(vcsExpandsDiffContext(expands, uncommitted)).toBe(true);
    expect(vcsExpandsDiffContext(expands, commit)).toBe(true);
    // Without its parent, a commit has nothing to read the unchanged lines at.
    expect(vcsExpandsDiffContext(expands, { kind: "commit", baseRef: null })).toBe(false);
    // A branch view without a base shows, and expands as, the uncommitted changes.
    expect(vcsExpandsDiffContext(expands, { kind: "branch-range", baseRef: null })).toBe(true);
    expect(vcsExpandsDiffContext(expands, { kind: "branch-range", baseRef: "main" })).toBe(false);
  });

  it("narrows a quick action to the steps the plugin supports", () => {
    expect(limitGitQuickAction(run("commit_push_pr"), plugin(), copy)).toMatchObject({
      action: "commit",
      label: "Commit",
    });
    expect(
      limitGitQuickAction(run("commit_push_pr"), plugin({ supportsPush: true }), copy),
    ).toMatchObject({ action: "commit_push", label: "Commit & push" });
    expect(limitGitQuickAction(run("create_pr"), plugin(), copy)).toMatchObject({
      kind: "show_hint",
      disabled: true,
      hint: copy.unsupportedHint,
    });
    expect(
      limitGitQuickAction(
        { label: "Publish", disabled: false, kind: "open_publish" },
        plugin(),
        copy,
      ),
    ).toMatchObject({ kind: "show_hint", disabled: true });
  });
});

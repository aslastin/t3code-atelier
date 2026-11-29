import type { ThreadPullRequestSnapshot } from "@t3tools/contracts";

import type { GitBranchPullRequest } from "../git/GitManager.ts";

/**
 * Atelier fork: a thread link's snapshot for a host plugin's change request, which the host
 * reports by branch without any timestamps. The moment T3 Code first saw a state stands in for
 * when it changed, so a merged or closed change request settles like any other.
 */
export function pluginPullRequestSnapshotFields(
  previous: ThreadPullRequestSnapshot | null,
  found: Pick<GitBranchPullRequest, "state" | "title" | "baseRef" | "headRef" | "changes">,
  nowIso: string,
): Omit<ThreadPullRequestSnapshot, "syncedAt"> {
  const unchanged =
    previous !== null &&
    previous.state === found.state &&
    previous.title === found.title &&
    previous.baseBranch === found.baseRef &&
    previous.headBranch === found.headRef &&
    previous.changedFiles === found.changes?.changedFiles &&
    previous.additions === found.changes?.additions &&
    previous.deletions === found.changes?.deletions;
  const seenAt = unchanged ? (previous.updatedAt ?? nowIso) : nowIso;
  const terminalAt = (kept: string | null | undefined) => (unchanged ? (kept ?? seenAt) : seenAt);
  return {
    state: found.state,
    title: found.title,
    headBranch: found.headRef,
    baseBranch: found.baseRef,
    isDraft: false,
    updatedAt: seenAt,
    closedAt: found.state === "closed" ? terminalAt(previous?.closedAt) : null,
    mergedAt: found.state === "merged" ? terminalAt(previous?.mergedAt) : null,
    ...(found.changes === undefined
      ? {}
      : {
          changedFiles: found.changes.changedFiles,
          additions: found.changes.additions,
          deletions: found.changes.deletions,
          changeBreakdown: found.changes.breakdown,
        }),
  };
}

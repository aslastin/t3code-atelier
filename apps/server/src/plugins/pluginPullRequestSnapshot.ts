import type { ChangeRequestChanges, ThreadPullRequestSnapshot } from "@t3tools/contracts";

import type { GitBranchPullRequest } from "../git/GitManager.ts";

const sameCount = (
  left: ChangeRequestChanges["breakdown"]["code"],
  right: ChangeRequestChanges["breakdown"]["code"],
) => left.additions === right.additions && left.deletions === right.deletions;

function sameChanges(previous: ThreadPullRequestSnapshot, changes: ChangeRequestChanges): boolean {
  const breakdown = previous.changeBreakdown;
  return (
    previous.changedFiles === changes.changedFiles &&
    previous.additions === changes.additions &&
    previous.deletions === changes.deletions &&
    breakdown != null &&
    (["code", "tests", "mocks", "generated", "docs"] as const).every((kind) =>
      sameCount(breakdown[kind], changes.breakdown[kind]),
    )
  );
}

/**
 * Atelier fork: a thread link's snapshot for a host plugin's change request. A host may print
 * no times: then when T3 Code first saw a state stands in for when it changed. One first read
 * already merged or closed gets no time, so, as on GitHub, it does not settle its thread, unless
 * T3 Code linked it open (`seenOpen`). A lookup may leave the counts out: the last ones stay.
 */
export function pluginPullRequestSnapshotFields(
  previous: ThreadPullRequestSnapshot | null,
  found: Pick<
    GitBranchPullRequest,
    | "state"
    | "title"
    | "baseRef"
    | "headRef"
    | "changes"
    | "updatedAt"
    | "mergedAt"
    | "closedAt"
    | "isDraft"
    | "mergeable"
    | "conflicting"
    | "mergeBlockedReason"
  >,
  nowIso: string,
  seenOpen: boolean,
): Omit<ThreadPullRequestSnapshot, "syncedAt"> {
  const isDraft = found.state === "open" && found.isDraft === true;
  const unchanged =
    previous !== null &&
    previous.state === found.state &&
    previous.title === found.title &&
    previous.baseBranch === found.baseRef &&
    previous.headBranch === found.headRef &&
    previous.isDraft === isDraft;
  const seenAt = unchanged ? (previous.updatedAt ?? nowIso) : nowIso;
  const terminalAt = (printed: string | null | undefined, kept: string | null | undefined) =>
    printed ??
    (previous === null
      ? seenOpen
        ? nowIso
        : null
      : previous.state === found.state
        ? (kept ?? null)
        : nowIso);
  const changes = found.changes;
  return {
    state: found.state,
    title: found.title,
    headBranch: found.headRef,
    baseBranch: found.baseRef,
    isDraft,
    // Only the host's yes offers a merge; a no keeps its reason for the row.
    ...(found.state !== "open" || (found.mergeable === undefined && found.conflicting !== true)
      ? {}
      : {
          mergeability:
            found.conflicting === true ? "conflicting" : found.mergeable ? "mergeable" : "unknown",
        }),
    ...(found.state === "open" && found.mergeable === false && found.mergeBlockedReason
      ? { mergeBlockedReason: found.mergeBlockedReason }
      : {}),
    // A push shows as other counts: the change request was updated then.
    updatedAt:
      found.updatedAt ??
      (changes !== undefined && previous !== null && !sameChanges(previous, changes)
        ? nowIso
        : seenAt),
    closedAt: found.state === "closed" ? terminalAt(found.closedAt, previous?.closedAt) : null,
    mergedAt: found.state === "merged" ? terminalAt(found.mergedAt, previous?.mergedAt) : null,
    ...(changes !== undefined
      ? {
          changedFiles: changes.changedFiles,
          additions: changes.additions,
          deletions: changes.deletions,
          changeBreakdown: changes.breakdown,
        }
      : previous?.changedFiles === undefined
        ? {}
        : {
            changedFiles: previous.changedFiles,
            ...(previous.additions === undefined ? {} : { additions: previous.additions }),
            ...(previous.deletions === undefined ? {} : { deletions: previous.deletions }),
            ...(previous.changeBreakdown == null
              ? {}
              : { changeBreakdown: previous.changeBreakdown }),
          }),
  };
}

import { sanitizeNewRefName } from "@t3tools/shared/git";

export interface ListedRefName {
  name: string;
  remoteName?: string | undefined;
}

type Match = { start: number; end: number };

// The pickers match the search as typed and sanitized as a new ref name.
function searchCandidates(name: string, query: string) {
  const normalized = query.trim().toLowerCase();
  const lower = name.toLowerCase();
  // Offsets index the rendered name, so a lowercasing that changes its length cannot map back.
  if (normalized === "" || lower.length !== name.length) return null;
  const candidates = [normalized, sanitizeNewRefName(normalized)].filter((value) => value !== "");
  return { lower, candidates };
}

// A search typed from the start of the name, or of the branch after its remote.
function findLeadingMatch({ name, remoteName }: ListedRefName, query: string): Match | null {
  const search = searchCandidates(name, query);
  if (search === null) return null;
  const remotePrefix = remoteName ? `${remoteName.toLowerCase()}/` : "";
  const starts =
    remotePrefix && search.lower.startsWith(remotePrefix) ? [0, remotePrefix.length] : [0];
  for (const candidate of search.candidates) {
    const start = starts.find((offset) => search.lower.startsWith(candidate, offset));
    if (start !== undefined) return { start, end: start + candidate.length };
  }
  return null;
}

/**
 * Where a picker's search sits in a ref name. A leading match comes first, then one that
 * reaches the last segment, which rows always show, then the first anywhere.
 */
export function findRefNameMatch(ref: ListedRefName, query: string): Match | null {
  const leading = findLeadingMatch(ref, query);
  if (leading !== null) return leading;
  const search = searchCandidates(ref.name, query);
  if (search === null) return null;
  const slash = ref.name.lastIndexOf("/");
  for (const candidate of search.candidates) {
    const inLeaf = search.lower.indexOf(candidate, Math.max(0, slash + 2 - candidate.length));
    const start = inLeaf >= 0 ? inLeaf : search.lower.indexOf(candidate);
    if (start >= 0) return { start, end: start + candidate.length };
  }
  return null;
}

// How much of a name its row folds into the ellipsis: the folders a leading match covers
// through their slash, which stays shown. A short one is not worth the ellipsis.
function collapsedLength(ref: ListedRefName, query: string) {
  const slash = ref.name.lastIndexOf("/");
  if (slash <= 0 || slash === ref.name.length - 1) return 0;
  const match = findLeadingMatch(ref, query);
  if (match === null) return 0;
  const through = ref.name.lastIndexOf("/", Math.min(match.end, slash + 1) - 1) + 1;
  // The slash must be typed: a match after the remote leaves the remote alone until then.
  return through > match.start && through > 3 ? through - 1 : 0;
}

/**
 * Whether a list's rows fold the folders the search typed from their start: only when every
 * row can, so the parts after them line up.
 */
export function collapsesRefFolders(refs: readonly ListedRefName[], query: string): boolean {
  return refs.length > 0 && refs.every((ref) => collapsedLength(ref, query) > 0);
}

/**
 * A ref name as its row shows it: the folder runs through the last slash and the rest is the
 * leaf. A collapsing row shows the folders its search covers as one ellipsis. A match in the
 * folder keeps the path through its segment whole, so rows cut only the folder after it. The
 * match indexes the shown text, `kept + folder + leaf`.
 */
export function refNameView(
  ref: ListedRefName,
  query = "",
  collapse = false,
): { kept: string; folder: string; leaf: string; collapsed: boolean; match: Match | null } {
  const { name } = ref;
  const slash = name.lastIndexOf("/");
  const found = findRefNameMatch(ref, query);
  if (slash <= 0 || slash === name.length - 1) {
    return { kept: "", folder: "", leaf: name, collapsed: false, match: found };
  }
  const collapsed = collapse ? collapsedLength(ref, query) : 0;
  const folder = collapsed > 0 ? `…${name.slice(collapsed, slash + 1)}` : name.slice(0, slash + 1);
  const match =
    collapsed === 0 || found === null
      ? found
      : found.end <= collapsed
        ? null
        : {
            start: Math.max(found.start, collapsed) - collapsed + 1,
            end: found.end - collapsed + 1,
          };
  // Through the slash after the match's last folder character; the final slash stays with the leaf.
  const keepEnd =
    match === null || match.start >= folder.length - 1
      ? 0
      : Math.min(
          folder.indexOf("/", Math.min(match.end, folder.length) - 1) + 1,
          folder.length - 1,
        );
  // A match only in the collapsed "…/" keeps nothing worth keeping.
  const kept = collapsed > 0 && keepEnd <= 2 ? "" : folder.slice(0, keepEnd);
  return {
    kept,
    folder: folder.slice(kept.length),
    leaf: name.slice(slash + 1),
    collapsed: collapsed > 0,
    match,
  };
}

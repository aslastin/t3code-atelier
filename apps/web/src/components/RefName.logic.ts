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
 * leaf. A collapsing row shows the folders its search covers as one ellipsis. The match
 * indexes the shown text.
 */
export function refNameView(
  ref: ListedRefName,
  query = "",
  collapse = false,
): { folder: string; leaf: string; collapsed: boolean; match: Match | null } {
  const { name } = ref;
  const slash = name.lastIndexOf("/");
  const match = findRefNameMatch(ref, query);
  if (slash <= 0 || slash === name.length - 1) {
    return { folder: "", leaf: name, collapsed: false, match };
  }
  const collapsed = collapse ? collapsedLength(ref, query) : 0;
  const folder = name.slice(collapsed, slash + 1);
  const leaf = name.slice(slash + 1);
  if (collapsed === 0) return { folder, leaf, collapsed: false, match };
  return {
    folder: `…${folder}`,
    leaf,
    collapsed: true,
    match:
      match === null || match.end <= collapsed
        ? null
        : {
            start: Math.max(match.start, collapsed) - collapsed + 1,
            end: match.end - collapsed + 1,
          },
  };
}

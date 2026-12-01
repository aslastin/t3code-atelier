import { sanitizeNewRefName } from "@t3tools/shared/git";

/**
 * The folders every listed ref name starts with, which the rows collapse to an ellipsis so
 * the parts that differ line up. A short one is not worth the ellipsis.
 */
export function sharedRefFolder(names: readonly string[]): string {
  const [first] = names;
  if (first === undefined || names.length < 2) return "";
  let shared = first.slice(0, first.lastIndexOf("/") + 1);
  for (const name of names) {
    // Stays within each name's folder, so every leaf keeps showing.
    const max = Math.min(shared.length, name.lastIndexOf("/") + 1);
    let length = 0;
    while (length < max && shared[length] === name[length]) length++;
    shared = shared.slice(0, shared.lastIndexOf("/", length - 1) + 1);
    if (shared === "") return "";
  }
  return shared.length > 3 ? shared : "";
}

// How much of a name its row folds into the ellipsis: the shared prefix up to its final slash.
function collapsedLength(name: string, shared: string) {
  const slash = name.lastIndexOf("/");
  if (shared === "" || slash <= 0 || slash === name.length - 1) return 0;
  return name.startsWith(shared) && shared.length <= slash + 1 ? shared.length - 1 : 0;
}

/**
 * A ref name's folder runs through its last slash; the rest is the leaf. A shared folder
 * prefix shows as an ellipsis before its final slash.
 */
export function splitRefName(name: string, shared = ""): { folder: string; leaf: string } {
  const slash = name.lastIndexOf("/");
  if (slash <= 0 || slash === name.length - 1) return { folder: "", leaf: name };
  const collapsed = collapsedLength(name, shared);
  const folder = name.slice(collapsed, slash + 1);
  return { folder: collapsed > 0 ? `…${folder}` : folder, leaf: name.slice(slash + 1) };
}

/**
 * Where a picker's search sits in a ref name, matched the way the pickers filter. The last
 * occurrence wins: rows cut the folder from the left, so an earlier one may be hidden.
 */
export function findRefNameMatch(
  name: string,
  query: string,
): { start: number; end: number } | null {
  const normalized = query.trim().toLowerCase();
  const lower = name.toLowerCase();
  // Offsets index the rendered name, so a lowercasing that changes its length cannot map back.
  if (normalized === "" || lower.length !== name.length) return null;
  for (const candidate of [normalized, sanitizeNewRefName(normalized)]) {
    const start = candidate === "" ? -1 : lower.lastIndexOf(candidate);
    if (start >= 0) return { start, end: start + candidate.length };
  }
  return null;
}

/** The match in the text a row shows, where a collapsed prefix is one ellipsis. */
export function findShownRefNameMatch(
  name: string,
  query: string,
  shared = "",
): { start: number; end: number } | null {
  const match = findRefNameMatch(name, query);
  const collapsed = collapsedLength(name, shared);
  if (match === null || collapsed === 0) return match;
  if (match.end <= collapsed) return null;
  return {
    start: Math.max(match.start, collapsed) - collapsed + 1,
    end: match.end - collapsed + 1,
  };
}

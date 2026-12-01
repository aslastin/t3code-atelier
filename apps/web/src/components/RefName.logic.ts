import { sanitizeNewRefName } from "@t3tools/shared/git";

/** A ref name's folder runs through its last slash; the rest is the leaf. */
export function splitRefName(name: string): { folder: string; leaf: string } {
  const slash = name.lastIndexOf("/");
  if (slash <= 0 || slash === name.length - 1) return { folder: "", leaf: name };
  return { folder: name.slice(0, slash + 1), leaf: name.slice(slash + 1) };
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

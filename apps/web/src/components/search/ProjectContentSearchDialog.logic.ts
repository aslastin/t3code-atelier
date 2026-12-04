import type { ProjectContentMatch } from "@t3tools/contracts";

/**
 * Atelier fork: the matches already shown, in place, then the new ones of a search that read more
 * changed files, so rows the user sees or has focused do not move.
 */
export function appendNewMatches(
  shown: ReadonlyArray<ProjectContentMatch>,
  next: ReadonlyArray<ProjectContentMatch>,
): ReadonlyArray<ProjectContentMatch> {
  const lineKey = (match: ProjectContentMatch) => `${match.lineNumber}:${match.path}`;
  const seen = new Set(shown.map(lineKey));
  const added = next.filter((match) => !seen.has(lineKey(match)));
  return added.length === 0 ? shown : [...shown, ...added];
}

/**
 * The selected row once the local rows changed. Published rows sit below the local ones, so a
 * selection among them moves with them and Enter still opens the row that was highlighted; one
 * among local rows that were replaced starts over.
 */
export function selectionAfterLocalRows(
  selected: number,
  rows: {
    readonly before: number;
    readonly after: number;
    /** The published rows, and the row past them when there is one. */
    readonly published: number;
    readonly replaced: boolean;
  },
): number {
  if (selected >= rows.before && selected < rows.before + rows.published)
    return selected - rows.before + rows.after;
  return rows.replaced ? 0 : selected;
}

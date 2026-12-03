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

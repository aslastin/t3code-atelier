import type { ProjectEntry, ProjectHostSearchSource } from "@t3tools/contracts";

import {
  hostFileRepositoryPath,
  type HostFileSnippet,
  type HostFileTarget,
} from "~/hostFileSurface";

/**
 * Atelier fork: how the files a host's index names sit beside the working copy's own in `@` and
 * in project text search.
 */

/** What a host is asked for `@`: nothing for the trigger alone or the characters that start a path. */
export function hostEntriesQuery(query: string | null): string | null {
  const text = query?.trim().replace(/^[@./]+/, "") ?? "";
  return text === "" ? null : text;
}

/** What `@` first asks a host for; a cut list grows from there to the most the menu shows. */
export const HOST_ENTRIES_LIMIT = 30;
const HOST_ENTRIES_MAX_LIMIT = 200;

/**
 * The limit a host's cut list is asked again with, or null with no more to ask for: the list
 * was whole, the host gave fewer than asked, or the menu shows its most.
 */
export function hostEntriesNextLimit(
  asked: number,
  answer: { readonly count: number; readonly truncated: boolean },
): number | null {
  if (!answer.truncated || answer.count < asked || asked >= HOST_ENTRIES_MAX_LIMIT) return null;
  return Math.min(asked * 3, HOST_ENTRIES_MAX_LIMIT);
}

/** The host's files a local suggestion does not already name: one path, one suggestion. */
export function hostEntriesBesideLocal<Entry extends { readonly path: string }>(
  local: ReadonlyArray<ProjectEntry>,
  hosted: ReadonlyArray<Entry>,
): ReadonlyArray<Entry> {
  const shown = new Set(local.map((entry) => entry.path));
  return hosted.filter((entry) => !shown.has(entry.path));
}

export type HostFileOpening =
  /** A read-only tab in the right panel, reading the file or showing the indexed line. */
  | { readonly kind: "tab"; readonly target: HostFileTarget; readonly line?: number }
  /** The host's own page for the file. */
  | { readonly kind: "link"; readonly url: string }
  | { readonly kind: "none" };

/**
 * Where a host's hit opens. At a known revision the file is read, or linked, at that revision
 * with the matched line. Without one a matched line may have moved since, so the tab shows the
 * line as the index held it; only a hit that names no line goes to the ref's current file.
 */
export function hostFileOpening(
  source: ProjectHostSearchSource,
  hit: { readonly path: string; readonly snippet?: HostFileSnippet },
  linkOf: (target: {
    readonly repository?: string | undefined;
    readonly path: string;
    readonly ref: string;
    readonly line?: number | undefined;
  }) => string | null,
): HostFileOpening {
  const target: HostFileTarget = {
    provider: source.provider,
    relativePath: hit.path,
    ref: source.ref,
    ...(source.indexRevision === undefined ? {} : { revision: source.indexRevision }),
    ...(source.repository === undefined ? {} : { repository: source.repository }),
    projectPath: source.projectPath,
    readsFiles: source.readsFiles,
  };
  const line = hit.snippet?.lineNumber;
  const pinned = source.indexRevision !== undefined;
  if (!pinned && hit.snippet !== undefined)
    return { kind: "tab", target: { ...target, snippet: hit.snippet } };
  if (source.readsFiles)
    return { kind: "tab", target, ...(pinned && line !== undefined ? { line } : {}) };
  const url = linkOf({
    repository: source.repository,
    path: hostFileRepositoryPath(target),
    ref: source.indexRevision ?? source.ref,
    line: pinned ? line : undefined,
  });
  return url === null ? { kind: "none" } : { kind: "link", url };
}

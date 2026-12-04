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

/**
 * The limit a host's cut list is asked again with, or null with no more to ask for: the list is
 * whole, it is as long as the view shows, or a longer one asked for came back no longer, as from
 * a host with a limit of its own.
 */
function hostNextLimit(
  asked: number,
  most: number,
  answer: { readonly count: number; readonly truncated: boolean },
  grewFrom: number | null,
): number | null {
  if (!answer.truncated || asked >= most) return null;
  if (grewFrom !== null && answer.count <= grewFrom) return null;
  return Math.min(asked * 3, most);
}

/**
 * What a view shows of a host's list as longer ones are asked for. The list of the same search
 * stays while a longer one is on its way, and when that one fails, to be asked for again.
 */
export function hostListView<List extends { readonly truncated: boolean }>(input: {
  /** The answer to the request as it is now, when it is a list. */
  readonly current: List | null;
  /** The last list this same search got, at whatever length. */
  readonly before: List | null;
  readonly waiting: boolean;
  readonly failed: boolean;
  /** The length the list had when a longer one was asked for; null at the first length. */
  readonly grewFrom: number | null;
  readonly limit: number;
  readonly maxLimit: number;
  readonly count: (list: List) => number;
}): {
  readonly list: List | null;
  /** Past the list's end: more to ask for, more on its way, or results the view will not show. */
  readonly more: "ask" | "loading" | "cut" | null;
  /** What asking for more does: the next length, or the failed request once more. */
  readonly next: number | "retry" | null;
} {
  if (input.current !== null) {
    const next = hostNextLimit(
      input.limit,
      input.maxLimit,
      { count: input.count(input.current), truncated: input.current.truncated },
      input.grewFrom,
    );
    return {
      list: input.current,
      more: next !== null ? "ask" : input.current.truncated ? "cut" : null,
      next,
    };
  }
  if (input.before !== null && input.waiting)
    return { list: input.before, more: "loading", next: null };
  if (input.before !== null && input.failed && input.grewFrom !== null)
    return { list: input.before, more: "ask", next: "retry" };
  return { list: null, more: null, next: null };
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

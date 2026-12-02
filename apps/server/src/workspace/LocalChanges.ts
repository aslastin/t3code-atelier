// @effect-diagnostics nodeBuiltinImport:off - lstat and readdir with file types, per listed path
import * as NodeFSP from "node:fs/promises";

import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as Path from "effect/Path";
import type * as Scope from "effect/Scope";

import {
  PROJECT_SEARCH_SOURCE_LOCAL,
  type ProjectEntry,
  type ProjectEntryKind,
  type ProjectSearchEntriesResult,
} from "@t3tools/contracts";
import { isProjectFaviconPath } from "@t3tools/shared/projectFavicon";
import { scoreQueryMatch } from "@t3tools/shared/searchRanking";

/**
 * Atelier fork: search in a VCS plugin's repository covers only the files its working copy
 * changed. The list comes from the plugin's commands; nothing here walks the tree, and file
 * reads stay within the listed paths.
 */

// A list this young answers as is; older, it still answers while one refresh runs behind it.
const FRESH_MS = 5_000;
const STALE_MAX_MS = 60_000;
// A folder the VCS reports as one new entry is read for its files, up to this many in all.
const EXPANDED_ENTRIES_MAX = 1_000;
const LOCAL_CHANGES_MAX_FILES = 5_000;
// Text search reads files up to this size, and this many per search.
export const LOCAL_CONTENT_MAX_FILE_BYTES = 1024 * 1024;
export const LOCAL_CONTENT_MAX_FILES = 1_000;

export interface LocalChanges {
  /** Changed files and the folders that hold them, relative to the project folder. */
  readonly entries: ReadonlyArray<ProjectEntry>;
  readonly files: ReadonlyArray<string>;
  readonly truncated: boolean;
}

/**
 * The repository-relative `paths` inside the project folder, relative to it. `projectPath` is the
 * project's folder relative to the repository root, `""` at the root; a sibling that only starts
 * with the same name stays out.
 */
export function pathsInProject(
  paths: ReadonlyArray<string>,
  projectPath: string,
): ReadonlyArray<string> {
  const prefix = projectPath === "" ? "" : `${projectPath}/`;
  const inside = new Set<string>();
  for (const raw of paths) {
    const entry = raw.replace(/\/+$/, "");
    if (entry === "" || !entry.startsWith(prefix) || entry.length === prefix.length) continue;
    const relative = entry.slice(prefix.length);
    if (
      relative.split("/").some((segment) => segment === "" || segment === "." || segment === "..")
    )
      continue;
    inside.add(relative);
  }
  return [...inside];
}

const parentOf = (entryPath: string) => {
  const index = entryPath.lastIndexOf("/");
  return index === -1 ? undefined : entryPath.slice(0, index);
};

/**
 * Keeps the listed paths that are still on disk, deleted ones dropped, and reads a listed folder,
 * as a VCS reports a new folder, for its files: never another file system or a repository below.
 */
export const readLocalChanges = Effect.fn("LocalChanges.read")(function* (
  path: Path.Path,
  cwd: string,
  relativePaths: ReadonlyArray<string>,
) {
  return yield* Effect.promise(async (): Promise<LocalChanges> => {
    const files = new Set<string>();
    let expanded = 0;
    let truncated = false;
    const add = (file: string) => {
      if (files.size >= LOCAL_CHANGES_MAX_FILES) truncated = true;
      else files.add(file);
    };
    for (const relative of relativePaths.toSorted()) {
      const info = await NodeFSP.lstat(path.join(cwd, relative)).catch(() => null);
      if (info === null) continue;
      if (!info.isDirectory()) {
        add(relative);
        continue;
      }
      const pending = [relative];
      while (pending.length > 0) {
        const folder = pending.shift()!;
        const children = await NodeFSP.readdir(path.join(cwd, folder), {
          withFileTypes: true,
        }).catch(() => []);
        if (children.some((child) => child.name === ".git")) continue;
        for (const child of children) {
          if (expanded >= EXPANDED_ENTRIES_MAX) {
            truncated = true;
            break;
          }
          expanded += 1;
          const childPath = `${folder}/${child.name}`;
          if (!child.isDirectory()) add(childPath);
          else {
            const childInfo = await NodeFSP.lstat(path.join(cwd, childPath)).catch(() => null);
            if (childInfo?.dev === info.dev) pending.push(childPath);
          }
        }
      }
    }
    const entries = new Map<string, ProjectEntry>();
    for (const file of files) {
      entries.set(file, { path: file, kind: "file", source: PROJECT_SEARCH_SOURCE_LOCAL });
      for (let parent = parentOf(file); parent; parent = parentOf(parent)) {
        if (entries.has(parent)) break;
        entries.set(parent, {
          path: parent,
          kind: "directory",
          source: PROJECT_SEARCH_SOURCE_LOCAL,
        });
      }
    }
    return { entries: [...entries.values()], files: [...files], truncated };
  });
});

const nameOf = (entryPath: string) => entryPath.slice(entryPath.lastIndexOf("/") + 1);

/** Ranks entries by name, then by path, as typing in `@` filters the list in memory. */
export function searchLocalEntries(
  changes: LocalChanges,
  query: string,
  limit: number,
  kind: ProjectEntryKind | undefined,
  imageOnly: boolean | undefined,
): ProjectSearchEntriesResult {
  const ranked: Array<{ readonly entry: ProjectEntry; readonly score: number }> = [];
  for (const entry of changes.entries) {
    if (
      imageOnly
        ? entry.kind !== "file" || !isProjectFaviconPath(entry.path)
        : kind !== undefined && entry.kind !== kind
    )
      continue;
    const value = entry.path.toLowerCase();
    const score =
      query === ""
        ? 0
        : (scoreQueryMatch({
            value: nameOf(value),
            query,
            exactBase: 0,
            prefixBase: 100,
            boundaryBase: 200,
            includesBase: 300,
            fuzzyBase: 1_000,
          }) ??
          scoreQueryMatch({
            value,
            query,
            exactBase: 0,
            prefixBase: 400,
            boundaryBase: 500,
            includesBase: 600,
            fuzzyBase: 2_000,
          }));
    if (score !== null) ranked.push({ entry, score });
  }
  ranked.sort(
    (left, right) =>
      left.score - right.score ||
      // Files before the folders that hold them, then by path.
      Number(left.entry.kind === "directory") - Number(right.entry.kind === "directory") ||
      left.entry.path.localeCompare(right.entry.path),
  );
  return {
    entries: ranked.slice(0, limit).map((item) => item.entry),
    truncated: changes.truncated || ranked.length > limit,
  };
}

interface Slot<E> {
  value: { readonly changes: LocalChanges; readonly at: number } | undefined;
  pending: Deferred.Deferred<LocalChanges, E> | undefined;
  generation: number;
}

/**
 * One list per key: concurrent reads share one refresh, a young list answers at once, and an
 * older one answers while one refresh runs behind it. `invalidate` makes the next read wait for
 * a fresh list.
 */
export const makeLocalChangesCache = Effect.fn("LocalChanges.makeCache")(function* <E>(
  load: (key: string) => Effect.Effect<LocalChanges, E>,
) {
  const scope = yield* Effect.scope;
  const slots = new Map<string, Slot<E>>();

  const start = (key: string, slot: Slot<E>, scope: Scope.Scope) => {
    const done = Deferred.makeUnsafe<LocalChanges, E>();
    const generation = slot.generation;
    slot.pending = done;
    return load(key).pipe(
      Effect.onExit((exit) =>
        Effect.gen(function* () {
          // An invalidation while it ran: the list may predate the change, so it is not kept.
          if (slot.generation === generation) {
            slot.pending = undefined;
            if (Exit.isSuccess(exit))
              slot.value = { changes: exit.value, at: yield* Clock.currentTimeMillis };
            // A failure shows on the next read rather than an older list.
            else slot.value = undefined;
          }
          yield* Deferred.done(done, exit);
        }),
      ),
      Effect.forkIn(scope),
      Effect.as(done),
    );
  };

  const get = Effect.fn("LocalChanges.get")(function* (key: string) {
    const now = yield* Clock.currentTimeMillis;
    let slot = slots.get(key);
    if (slot === undefined) {
      slot = { value: undefined, pending: undefined, generation: 0 };
      slots.set(key, slot);
    }
    const value = slot.value;
    if (value !== undefined && now - value.at < STALE_MAX_MS) {
      if (now - value.at >= FRESH_MS && slot.pending === undefined) yield* start(key, slot, scope);
      return value.changes;
    }
    const pending = slot.pending ?? (yield* start(key, slot, scope));
    return yield* Deferred.await(pending);
  });

  /** Drops the lists of `matches` keys; a refresh already running is not kept. */
  const invalidate = (matches: (key: string) => boolean) =>
    Effect.sync(() => {
      for (const [key, slot] of slots) {
        if (!matches(key)) continue;
        slot.generation += 1;
        slot.pending = undefined;
        slot.value = undefined;
      }
    });

  return { get, invalidate };
});

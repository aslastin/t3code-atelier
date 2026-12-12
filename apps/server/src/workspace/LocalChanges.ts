// oxlint-disable effecttsgo/node-builtin-import -- lstat, opendir and reads of listed paths, vm and read timeouts
import * as NodeFSP from "node:fs/promises";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeVM from "node:vm";

import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";

import {
  type ProjectContentMatch,
  type ProjectEntry,
  type ProjectEntryKind,
  type ProjectSearchContentsInput,
  type ProjectSearchEntriesResult,
} from "@t3tools/contracts";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import { isProjectFaviconPath } from "@t3tools/shared/projectFavicon";
import { scoreQueryMatch } from "@t3tools/shared/searchRanking";

import {
  CONTENT_LINE_MAX_LENGTH,
  CONTENT_SEARCH_MAX_MATCHES_PER_FILE,
  escapeRegExp,
  isWholeWordRange,
} from "./WorkspaceSearchIndex.ts";

/**
 * Atelier fork: search in a VCS plugin's repository covers only the files its working copy
 * changed. The list comes from the plugin's commands; nothing here walks the tree, and file
 * reads stay within the listed paths.
 */

// A list this young answers as is; older, it still answers while one refresh runs behind it.
const FRESH_MS = 5_000;
const STALE_MAX_MS = 60_000;
const EVICT_EVERY_MS = 60_000;
// A folder the VCS reports as one new entry is read for its files, up to this many in all.
const EXPANDED_ENTRIES_MAX = 1_000;
const LOCAL_CHANGES_MAX_FILES = 5_000;
// Text search reads files up to this size, this many per search, and this much in all.
const LOCAL_CONTENT_MAX_FILE_BYTES = 1024 * 1024;
const LOCAL_CONTENT_MAX_FILES = 1_000;
const LOCAL_CONTENT_MAX_TOTAL_BYTES = 32 * 1024 * 1024;
const LOCAL_CONTENT_READ_CONCURRENCY = 16;
// Reads that run longer, as a first read of many files on a mount, end the search with what was
// found; the reads still running finish behind it, so searching again goes further.
const LOCAL_CONTENT_READ_BUDGET_MS = 3_000;
// A user's pattern runs in a vm context, which can stop one that backtracks without end.
const LOCAL_CONTENT_TIME_BUDGET_MS = 1_000;
// As Git's -I: a NUL byte near the start marks a binary file.
const BINARY_PROBE_BYTES = 8_000;
const READ_CHUNK_BYTES = 256 * 1024;

export interface LocalChanges {
  /** Changed files and the folders that hold them, relative to the project folder. */
  readonly entries: ReadonlyArray<ProjectEntry>;
  readonly files: ReadonlyArray<string>;
  readonly truncated: boolean;
}

/**
 * The repository-relative `paths` inside the project folder, relative to it. `projectPath` is the
 * project's folder relative to the repository root, `""` at the root; a sibling that only starts
 * with the same name stays out. A listed folder that holds the project, as a VCS reports a new
 * folder, lists the whole project as `""`.
 */
export function pathsInProject(
  paths: ReadonlyArray<string>,
  projectPath: string,
): ReadonlyArray<string> {
  const prefix = projectPath === "" ? "" : `${projectPath}/`;
  const inside = new Set<string>();
  for (const raw of paths) {
    const entry = raw.replace(/\/+$/, "");
    if (entry === "" || entry.split("/").some((segment) => segment === "." || segment === ".."))
      continue;
    if (projectPath !== "" && (entry === projectPath || prefix.startsWith(`${entry}/`))) {
      inside.add("");
      continue;
    }
    if (!entry.startsWith(prefix) || entry.length === prefix.length) continue;
    const relative = entry.slice(prefix.length);
    if (relative.split("/").some((segment) => segment === "")) continue;
    inside.add(relative);
  }
  return [...inside];
}

const parentOf = (entryPath: string) => {
  const index = entryPath.lastIndexOf("/");
  return index === -1 ? undefined : entryPath.slice(0, index);
};

const joinEntry = (folder: string, name: string) => (folder === "" ? name : `${folder}/${name}`);

/**
 * Keeps the listed paths that are still on disk inside the project folder, deleted ones dropped,
 * and reads a listed folder, as a VCS reports a new folder, for its files: within the project's
 * own file system, never into a repository or a plugin's checkout below it.
 */
export const readLocalChanges = Effect.fn("LocalChanges.read")(function* (
  path: Path.Path,
  cwd: string,
  relativePaths: ReadonlyArray<string>,
  markers: ReadonlyArray<string>,
) {
  return yield* Effect.promise(async (): Promise<LocalChanges> => {
    const files = new Set<string>();
    let budget = EXPANDED_ENTRIES_MAX;
    let truncated = false;
    const add = (file: string) => {
      if (files.size >= LOCAL_CHANGES_MAX_FILES) truncated = true;
      else files.add(file);
    };
    const root = await NodeFSP.realpath(cwd).catch(() => cwd);
    const rootDevice = (await NodeFSP.stat(root).catch(() => null))?.dev;
    const exists = (target: string) =>
      NodeFSP.access(target).then(
        () => true,
        () => false,
      );
    const holdsCheckout = async (folder: string) => {
      for (const marker of [".git", ...markers])
        if (await exists(path.join(cwd, folder, marker))) return true;
      return false;
    };
    // Changed files cluster in a few folders, and each lookup is a round trip on a mount.
    const folderRealpaths = new Map<string, Promise<string | null>>();
    const realFolder = (folder: string) => {
      let real = folderRealpaths.get(folder);
      if (real === undefined) {
        real = NodeFSP.realpath(folder).catch(() => null);
        folderRealpaths.set(folder, real);
      }
      return real;
    };
    for (const relative of relativePaths.toSorted()) {
      if (truncated && files.size >= LOCAL_CHANGES_MAX_FILES) break;
      const absolute = path.join(cwd, relative);
      const info = await NodeFSP.lstat(absolute).catch(() => null);
      if (info === null) continue;
      // A link among the folders above it could lead out of the project.
      const parent = relative === "" ? root : await realFolder(path.dirname(absolute));
      const fromRoot = parent === null ? ".." : path.relative(root, parent);
      if (fromRoot === ".." || fromRoot.startsWith(`..${path.sep}`) || path.isAbsolute(fromRoot))
        continue;
      if (!info.isDirectory()) {
        add(relative);
        continue;
      }
      if (info.dev !== rootDevice || (relative !== "" && (await holdsCheckout(relative)))) continue;
      const pending = [relative];
      const full = () => truncated && files.size >= LOCAL_CHANGES_MAX_FILES;
      while (pending.length > 0 && budget > 0 && !full()) {
        const folder = pending.shift()!;
        const dir = await NodeFSP.opendir(path.join(cwd, folder)).catch(() => null);
        if (dir === null) continue;
        try {
          for await (const child of dir) {
            if (budget === 0 || full()) break;
            budget -= 1;
            const childPath = joinEntry(folder, child.name);
            if (!child.isDirectory()) add(childPath);
            else {
              const childInfo = await NodeFSP.lstat(path.join(cwd, childPath)).catch(() => null);
              if (childInfo?.dev === rootDevice && !(await holdsCheckout(childPath)))
                pending.push(childPath);
            }
          }
        } finally {
          await dir.close().catch(() => undefined);
        }
      }
      if (budget === 0) truncated = true;
    }
    const entries = new Map<string, ProjectEntry>();
    for (const file of files) {
      entries.set(file, { path: file, kind: "file" });
      for (let parent = parentOf(file); parent; parent = parentOf(parent)) {
        if (entries.has(parent)) break;
        entries.set(parent, { path: parent, kind: "directory" });
      }
    }
    return { entries: [...entries.values()], files: [...files], truncated };
  });
});

// Runs in a vm context, once per file: the lines of `text` that match, as the built-in search
// reports them, at most `maxPerFile` and whether there were more. `isWholeWord` and `splitsPair`
// are the built-in search's own checks.
const MATCH_LINES_SCRIPT = `(() => {
  const re = new RegExp(pattern, flags);
  const unicode = flags.includes("u");
  const lines = text.split("\\n");
  // The newline that ends the last line starts no line of its own.
  if (lines.at(-1) === "") lines.pop();
  const found = [];
  let capped = false;
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].endsWith("\\r") ? lines[index].slice(0, -1) : lines[index];
    const content = line.slice(0, splitsPair(line, lineMax) ? lineMax - 1 : lineMax);
    const ranges = [];
    let matched = false;
    re.lastIndex = 0;
    for (let match = re.exec(line); match !== null; match = re.exec(line)) {
      const start = match.index;
      const end = start + match[0].length;
      if (end === start) {
        // An empty match, as \`^$\` on a blank line, matches the line without a range.
        matched ||= !wholeWord;
        re.lastIndex = start + (unicode && line.codePointAt(start) > 0xffff ? 2 : 1);
        continue;
      }
      // Past the shown part of a long line a match has no range, and no word to check.
      if (end > content.length) {
        matched ||= !wholeWord;
        continue;
      }
      const range = { start, end };
      if (wholeWord && !isWholeWord(content, range)) continue;
      matched = true;
      ranges.push(range);
    }
    if (!matched) continue;
    if (found.length >= maxPerFile) {
      capped = true;
      break;
    }
    found.push([index + 1, content, ranges]);
  }
  return { found, capped };
})()`;
const matchLinesScript = new NodeVM.Script(MATCH_LINES_SCRIPT);

export class LocalContentSearchTimedOut extends Schema.TaggedError<LocalContentSearchTimedOut>()(
  "LocalContentSearchTimedOut",
  {},
) {}

const TIMED_OUT = Symbol("timed out");

// Shared by searches running at once, so a file still on its first read is not read twice.
const pendingLoads = new Map<string, Promise<Buffer | null>>();

/**
 * The file's bytes, or nothing for a binary file or one past the size limit: read in steps, so
 * neither costs more than its first bytes, even when the file grew since it was listed.
 */
async function readTextFile(file: string): Promise<Buffer | null> {
  const handle = await NodeFSP.open(file, "r");
  try {
    const chunks: Array<Buffer> = [];
    let total = 0;
    let probed = false;
    for (;;) {
      const size = total < BINARY_PROBE_BYTES ? BINARY_PROBE_BYTES - total : READ_CHUNK_BYTES;
      const chunk = Buffer.allocUnsafe(size);
      const { bytesRead } = await handle.read(chunk, 0, size, null);
      if (bytesRead === 0) break;
      // A short read is copied out, so it does not hold on to the whole chunk behind it.
      chunks.push(bytesRead === size ? chunk : Buffer.from(chunk.subarray(0, bytesRead)));
      total += bytesRead;
      if (total > LOCAL_CONTENT_MAX_FILE_BYTES) return null;
      if (!probed && total >= BINARY_PROBE_BYTES) {
        probed = true;
        if (Buffer.concat(chunks).subarray(0, BINARY_PROBE_BYTES).includes(0)) return null;
      }
    }
    const bytes = Buffer.concat(chunks, total);
    return !probed && bytes.includes(0) ? null : bytes;
  } finally {
    await handle.close();
  }
}
const OUT_OF_READ_TIME = Symbol("out of read time");

/** Why `source` does not compile with `flags`, or nothing when it does. */
function regexError(source: string, flags: string): string | undefined {
  try {
    return RegExp(source, flags) instanceof RegExp ? undefined : "Invalid regex";
  } catch (error) {
    return error instanceof Error ? error.message : "Invalid regex";
  }
}

/**
 * Text search over the listed files, reading nothing else: as the built-in search, with case,
 * whole word and regular expressions, an invalid pattern searched as plain text.
 */
export const searchLocalContents = Effect.fn("LocalChanges.searchContents")(function* (
  path: Path.Path,
  cwd: string,
  changes: LocalChanges,
  input: Omit<ProjectSearchContentsInput, "cwd">,
  readBudgetMs = LOCAL_CONTENT_READ_BUDGET_MS,
) {
  const result = yield* Effect.promise(async (signal) => {
    const startedReading = performance.now();
    const caseFlag = input.caseSensitive ? "" : "i";
    let pattern = escapeRegExp(input.query);
    let flags = `gu${caseFlag}`;
    let regexFallbackError: string | undefined;
    if (input.useRegex) {
      // A leading inline flag group, as `(?i)error` in the built-in search, becomes a flag.
      const inline = /^\(\?([ims]+)\)/.exec(input.query);
      const source = inline ? input.query.slice(inline[0].length) : input.query;
      const extra = [...new Set(inline?.[1] ?? "")].filter((flag) => flag !== caseFlag).join("");
      // Unicode mode first; a pattern only the legacy syntax accepts, such as `\_`, still runs.
      const valid = [`gu${caseFlag}${extra}`, `g${caseFlag}${extra}`].find(
        (candidate) => regexError(source, candidate) === undefined,
      );
      if (valid === undefined) {
        regexFallbackError = regexError(source, "u") ?? "Invalid regex";
      } else {
        pattern = source;
        flags = valid;
      }
    }
    const context = NodeVM.createContext({
      pattern,
      flags,
      wholeWord: input.wholeWord,
      maxPerFile: CONTENT_SEARCH_MAX_MATCHES_PER_FILE,
      lineMax: CONTENT_LINE_MAX_LENGTH,
      isWholeWord: isWholeWordRange,
      splitsPair: splitsSurrogatePair,
      text: "",
    });
    const stopTimer = new AbortController();
    const stopped = Promise.race([
      NodeTimersPromises.setTimeout<typeof OUT_OF_READ_TIME>(
        Math.max(0, readBudgetMs - (performance.now() - startedReading)),
        OUT_OF_READ_TIME,
        { signal: stopTimer.signal },
      ).catch((): typeof OUT_OF_READ_TIME => OUT_OF_READ_TIME),
      // A request the client gave up on stops reading too.
      new Promise<typeof OUT_OF_READ_TIME>((resolve) =>
        signal.addEventListener("abort", () => resolve(OUT_OF_READ_TIME), { once: true }),
      ),
    ]);
    const outOfReadTime = () =>
      signal.aborted || performance.now() - startedReading >= readBudgetMs;
    const candidates = changes.files.slice(0, LOCAL_CONTENT_MAX_FILES);
    let truncated = changes.truncated || changes.files.length > LOCAL_CONTENT_MAX_FILES;
    let unreadFiles = 0;
    let matchCount = 0;
    const foundByFile: Array<{
      readonly index: number;
      readonly matches: Array<ProjectContentMatch>;
    }> = [];
    // One subscription per read: a read stalled on the mount holds no more than that, and nothing
    // once the search is over.
    const landedReads: Array<readonly [number, Buffer | null]> = [];
    let searchOver = false;
    try {
      const resolvedRoot = await Promise.race([
        NodeFSP.realpath(cwd)
          .catch(() => cwd)
          .then(async (root) => ({
            root,
            device: (await NodeFSP.stat(root).catch(() => null))?.dev,
          })),
        stopped,
      ]);
      if (resolvedRoot === OUT_OF_READ_TIME) {
        return { matches: [], truncated: true, unreadFiles: candidates.length };
      }
      const { root, device: rootDevice } = resolvedRoot;
      // Checked again at read time: a folder above may have become a link since it was listed.
      const load = async (absolute: string) => {
        const target = await NodeFSP.realpath(absolute).catch(() => null);
        const fromRoot = target === null ? ".." : path.relative(root, target);
        if (fromRoot === ".." || fromRoot.startsWith(`..${path.sep}`) || path.isAbsolute(fromRoot))
          return null;
        const info = await NodeFSP.stat(target!).catch(() => null);
        if (!info?.isFile() || info.dev !== rootDevice || info.size > LOCAL_CONTENT_MAX_FILE_BYTES)
          return null;
        return readTextFile(target!).catch(() => null);
      };
      // Only matching counts against the budget: reads on a slow mount do not.
      let matchingMs = 0;
      let bytesRead = 0;
      // A few reads at a time, each taken as it lands: on a mount a first read can wait long.
      const inFlight = new Set<number>();
      let wake: (() => void) | undefined;
      let next = 0;
      const refill = () => {
        while (inFlight.size < LOCAL_CONTENT_READ_CONCURRENCY && next < candidates.length) {
          const index = next++;
          const absolute = path.join(cwd, candidates[index]!);
          // Per project root: the read was checked against the root of the search that started it.
          const key = `${root}\0${absolute}`;
          let pending = pendingLoads.get(key);
          if (pending === undefined) {
            const started = load(absolute).finally(() => pendingLoads.delete(key));
            pendingLoads.set(key, started);
            pending = started;
          }
          inFlight.add(index);
          void pending.then((bytes) => {
            if (searchOver) return;
            landedReads.push([index, bytes]);
            wake?.();
          });
        }
      };
      refill();
      while (inFlight.size > 0) {
        if (matchCount > input.limit) break;
        while (landedReads.length === 0 && !outOfReadTime()) {
          const woken = new Promise<void>((resolve) => {
            wake = resolve;
          });
          if ((await Promise.race([woken, stopped])) === OUT_OF_READ_TIME) break;
        }
        const landed = landedReads.shift();
        if (landed === undefined) {
          unreadFiles = inFlight.size + (candidates.length - next);
          truncated = true;
          break;
        }
        const [index, bytes] = landed;
        inFlight.delete(index);
        if (bytes !== null && bytesRead + bytes.length > LOCAL_CONTENT_MAX_TOTAL_BYTES) {
          truncated = true;
          break;
        }
        refill();
        if (bytes === null) continue;
        bytesRead += bytes.length;
        const remaining = Math.ceil(LOCAL_CONTENT_TIME_BUDGET_MS - matchingMs);
        let scanned:
          | {
              readonly found: Array<[number, string, Array<{ start: number; end: number }>]>;
              readonly capped: boolean;
            }
          | undefined;
        const startedAt = performance.now();
        try {
          context.text = bytes.toString("utf8");
          scanned =
            remaining > 0
              ? matchLinesScript.runInContext(context, { timeout: remaining })
              : undefined;
        } catch (error) {
          if ((error as { code?: string }).code !== "ERR_SCRIPT_EXECUTION_TIMEOUT") throw error;
        } finally {
          matchingMs += performance.now() - startedAt;
          context.text = "";
        }
        // Out of time: what was found so far, or a failure when nothing was.
        if (scanned === undefined) {
          if (matchCount === 0) return TIMED_OUT;
          truncated = true;
          break;
        }
        const { found } = scanned;
        // As the built-in search: a file with more matching lines than its cap is not all shown.
        if (scanned.capped) truncated = true;
        if (found.length === 0) continue;
        matchCount += found.length;
        foundByFile.push({
          index,
          matches: found.map(([lineNumber, lineContent, ranges]) => ({
            path: candidates[index]!,
            lineNumber,
            lineContent,
            matchRanges: ranges.map(({ start, end }) => ({ start, end })),
          })),
        });
      }
    } finally {
      searchOver = true;
      landedReads.length = 0;
      stopTimer.abort();
    }
    // In the listed order, whichever read landed first.
    const matches = foundByFile
      .toSorted((left, right) => left.index - right.index)
      .flatMap((file) => file.matches);
    return {
      matches: matches.slice(0, input.limit),
      truncated: truncated || matches.length > input.limit,
      ...(unreadFiles > 0 ? { unreadFiles } : {}),
      ...(regexFallbackError !== undefined ? { regexFallbackError } : {}),
    };
  });
  if (result === TIMED_OUT) return yield* new LocalContentSearchTimedOut();
  return result;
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
  onEvict: (key: string) => void = () => {},
) {
  const scope = yield* Effect.scope;
  const slots = new Map<string, Slot<E>>();

  // A list too old to show is dropped, so worktrees nobody searches any more hold no memory.
  yield* Effect.gen(function* () {
    yield* Effect.sleep(EVICT_EVERY_MS);
    const now = yield* Clock.currentTimeMillis;
    for (const [key, slot] of slots) {
      if (slot.pending !== undefined) continue;
      if (slot.value !== undefined && now - slot.value.at < STALE_MAX_MS) continue;
      slots.delete(key);
      onEvict(key);
    }
  }).pipe(Effect.forever, Effect.forkIn(scope));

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

  const get: (key: string) => Effect.Effect<LocalChanges, E> = Effect.fn("LocalChanges.get")(
    function* (key: string) {
      const now = yield* Clock.currentTimeMillis;
      let slot = slots.get(key);
      if (slot === undefined) {
        slot = { value: undefined, pending: undefined, generation: 0 };
        slots.set(key, slot);
      }
      const value = slot.value;
      if (value !== undefined && now - value.at < STALE_MAX_MS) {
        if (now - value.at >= FRESH_MS && slot.pending === undefined)
          yield* start(key, slot, scope);
        return value.changes;
      }
      const generation = slot.generation;
      const pending = slot.pending ?? (yield* start(key, slot, scope));
      const exit = yield* Effect.exit(Deferred.await(pending));
      // Invalidated while it waited, as by a checkout: the list, or its failure, may predate it.
      if (slot.generation !== generation) return yield* get(key);
      return yield* exit;
    },
  );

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

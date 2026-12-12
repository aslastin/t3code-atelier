// oxlint-disable effecttsgo/node-builtin-import -- Fixtures build temp folders and symlinks synchronously.
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Path from "effect/Path";
import * as TestClock from "effect/testing/TestClock";

import {
  makeLocalChangesCache,
  pathsInProject,
  readLocalChanges,
  searchLocalContents,
  type LocalChanges,
} from "./LocalChanges.ts";

const listed = (files: ReadonlyArray<string>): LocalChanges => ({
  entries: files.map((file) => ({ path: file, kind: "file" })),
  files,
  truncated: false,
});

describe("pathsInProject", () => {
  it("keeps the project's own paths, relative to it, and none of a sibling's", () => {
    const paths = ["x/a.ts", "xy/b.ts", "y/c.ts", "x/new/", "x", "top.ts"];
    // `x` itself, listed as one new entry, is the whole project.
    expect(pathsInProject(paths, "x")).toEqual(["a.ts", "new", ""]);
    expect(pathsInProject(paths, "xy")).toEqual(["b.ts"]);
    expect(pathsInProject(paths, "")).toEqual([
      "x/a.ts",
      "xy/b.ts",
      "y/c.ts",
      "x/new",
      "x",
      "top.ts",
    ]);
    expect(pathsInProject(["x/../y/c.ts", "x/./a.ts"], "x")).toEqual([]);
    // A new folder reported as one entry holds a project below it: the whole project is new.
    expect(pathsInProject(["fresh", "freshly/b.ts"], "fresh/app")).toEqual([""]);
  });
});

describe("readLocalChanges", () => {
  it.effect("drops deleted paths and reads a new folder for its files", () =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const cwd = NodeFS.mkdtempSync(`${NodeOS.tmpdir()}/t3-local-changes-`);
      NodeFS.mkdirSync(`${cwd}/src/new/deep`, { recursive: true });
      NodeFS.writeFileSync(`${cwd}/src/edited.ts`, "");
      NodeFS.writeFileSync(`${cwd}/src/new/a.ts`, "");
      NodeFS.writeFileSync(`${cwd}/src/new/deep/b.ts`, "");
      // A repository or a plugin's checkout inside a new folder is its own, so it is not read.
      NodeFS.mkdirSync(`${cwd}/src/new/vendor/.git`, { recursive: true });
      NodeFS.writeFileSync(`${cwd}/src/new/vendor/c.ts`, "");
      NodeFS.mkdirSync(`${cwd}/src/new/kite/.kite`, { recursive: true });
      NodeFS.writeFileSync(`${cwd}/src/new/kite/.kite/HEAD`, "main\n");
      NodeFS.writeFileSync(`${cwd}/src/new/kite/d.ts`, "");
      // A path through a link that leaves the project is not read.
      const outside = NodeFS.mkdtempSync(`${NodeOS.tmpdir()}/t3-local-outside-`);
      NodeFS.writeFileSync(`${outside}/secret.ts`, "");
      NodeFS.symlinkSync(outside, `${cwd}/link`);
      const changes = yield* readLocalChanges(
        path,
        cwd,
        ["src/edited.ts", "src/gone.ts", "src/new", "link/secret.ts"],
        [".kite/HEAD"],
      );
      expect(changes.files.toSorted()).toEqual([
        "src/edited.ts",
        "src/new/a.ts",
        "src/new/deep/b.ts",
      ]);
      expect(
        changes.entries
          .filter((entry) => entry.kind === "directory")
          .map((entry) => entry.path)
          .toSorted(),
      ).toEqual(["src", "src/new", "src/new/deep"]);
      NodeFS.rmSync(cwd, { recursive: true, force: true });
      NodeFS.rmSync(outside, { recursive: true, force: true });
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});

describe("searchLocalContents", () => {
  const search = (
    cwd: string,
    files: ReadonlyArray<string>,
    input: Partial<Parameters<typeof searchLocalContents>[3]> & { readonly query: string },
    readBudgetMs?: number,
  ) =>
    Effect.gen(function* () {
      const path = yield* Path.Path;
      return yield* searchLocalContents(
        path,
        cwd,
        listed(files),
        {
          limit: 50,
          caseSensitive: false,
          wholeWord: false,
          useRegex: false,
          ...input,
        },
        readBudgetMs,
      );
    }).pipe(Effect.provide(NodeServices.layer));

  it.effect("reads only the listed files, as the built-in search matches", () =>
    Effect.gen(function* () {
      const cwd = NodeFS.mkdtempSync(`${NodeOS.tmpdir()}/t3-local-contents-`);
      // Whole words past many lines that only contain the word, beyond any per-file cap.
      NodeFS.writeFileSync(`${cwd}/a.ts`, `${"testing\n".repeat(1_100)}a test here\r\n`);
      NodeFS.writeFileSync(`${cwd}/unlisted.ts`, "a test here\n");
      NodeFS.writeFileSync(`${cwd}/binary.bin`, Buffer.from([0x74, 0x65, 0x73, 0x74, 0, 1]));
      const words = yield* search(cwd, ["a.ts", "binary.bin", "gone.ts"], {
        query: "TEST",
        wholeWord: true,
      });
      expect(words).toEqual({
        matches: [
          {
            path: "a.ts",
            lineNumber: 1_101,
            lineContent: "a test here",
            matchRanges: [{ start: 2, end: 6 }],
          },
        ],
        truncated: false,
      });
      // Out of time to read, the search answers with what it has and what it left unread.
      expect(yield* search(cwd, ["a.ts", "binary.bin"], { query: "test" }, 0)).toEqual({
        matches: [],
        truncated: true,
        unreadFiles: 2,
      });
      // An empty match finds a blank line, and a leading inline flag works as a flag.
      NodeFS.writeFileSync(`${cwd}/d.ts`, "first\n\nTODO later\n");
      const blank = yield* search(cwd, ["d.ts"], { query: "^$", useRegex: true });
      expect(blank.matches.map((match) => [match.lineNumber, match.matchRanges])).toEqual([
        [2, []],
      ]);
      const inline = yield* search(cwd, ["d.ts"], {
        query: "(?i)todo",
        useRegex: true,
        caseSensitive: true,
      });
      expect(inline.matches.map((match) => match.lineNumber)).toEqual([3]);
      expect(inline.regexFallbackError).toBeUndefined();
      // An invalid pattern is searched as plain text, and says why.
      NodeFS.writeFileSync(`${cwd}/b.ts`, "call(x\n");
      const invalid = yield* search(cwd, ["b.ts"], { query: "call(", useRegex: true });
      expect(invalid.matches.map((match) => match.lineContent)).toEqual(["call(x"]);
      expect(invalid.regexFallbackError).toBeDefined();
      // As the built-in search: a file with more matching lines than its cap says there are
      // more, and a long line is cut before an emoji's first half, never through it.
      NodeFS.writeFileSync(`${cwd}/many.ts`, "hit\n".repeat(101));
      const many = yield* search(cwd, ["many.ts"], { query: "hit", limit: 500 });
      expect([many.matches.length, many.truncated]).toEqual([100, true]);
      NodeFS.writeFileSync(`${cwd}/emoji.ts`, `hit${"x".repeat(508)}\u{1F600}tail\n`);
      const [cut] = (yield* search(cwd, ["emoji.ts"], { query: "hit" })).matches;
      expect(cut?.lineContent).toBe(`hit${"x".repeat(508)}`);
      // A pattern that backtracks without end stops instead of holding the server.
      NodeFS.writeFileSync(`${cwd}/c.ts`, `${"a".repeat(40)}!\n`);
      const slow = yield* search(cwd, ["c.ts"], { query: "(a+)+$", useRegex: true }).pipe(
        Effect.flip,
      );
      expect(slow._tag).toBe("LocalContentSearchTimedOut");
      NodeFS.rmSync(cwd, { recursive: true, force: true });
    }),
  );
});

describe("makeLocalChangesCache", () => {
  it.effect("shares one refresh between cold reads, and lists again after a change", () =>
    Effect.gen(function* () {
      const release = yield* Deferred.make<void>();
      let loads = 0;
      const cache = yield* makeLocalChangesCache((_key: string) =>
        Effect.gen(function* () {
          loads += 1;
          yield* Deferred.await(release);
          return listed([`file-${loads}.ts`]);
        }),
      );
      const first = yield* Effect.forkChild(cache.get("/repo/x"));
      const second = yield* Effect.forkChild(cache.get("/repo/x"));
      yield* Deferred.succeed(release, undefined);
      expect((yield* Fiber.join(first)).files).toEqual(["file-1.ts"]);
      expect((yield* Fiber.join(second)).files).toEqual(["file-1.ts"]);
      expect(loads).toBe(1);

      // A young list answers without the plugin.
      expect((yield* cache.get("/repo/x")).files).toEqual(["file-1.ts"]);
      expect(loads).toBe(1);

      // A known change waits for a fresh list, for the folder and any project inside it.
      yield* cache.invalidate((key) => key.startsWith("/repo"));
      expect((yield* cache.get("/repo/x")).files).toEqual(["file-2.ts"]);
      expect(loads).toBe(2);
    }).pipe(Effect.scoped),
  );

  it.effect("lists again for a read that waited through an invalidation", () =>
    Effect.gen(function* () {
      const release = yield* Deferred.make<void>();
      let loads = 0;
      const cache = yield* makeLocalChangesCache((_key: string) =>
        Effect.gen(function* () {
          loads += 1;
          if (loads === 1) yield* Deferred.await(release);
          return listed([`file-${loads}.ts`]);
        }),
      );
      const waiting = yield* Effect.forkChild(cache.get("/repo"));
      yield* Effect.yieldNow;
      // A checkout lands while the first listing runs.
      yield* cache.invalidate(() => true);
      yield* Deferred.succeed(release, undefined);
      expect((yield* Fiber.join(waiting)).files).toEqual(["file-2.ts"]);
    }).pipe(Effect.scoped),
  );

  it.effect("answers from an older list while one refresh runs behind it", () =>
    Effect.gen(function* () {
      let loads = 0;
      const cache = yield* makeLocalChangesCache((_key: string) =>
        Effect.sync(() => {
          loads += 1;
          return listed([`file-${loads}.ts`]);
        }),
      );
      expect((yield* cache.get("/repo")).files).toEqual(["file-1.ts"]);
      yield* TestClock.adjust("10 seconds");
      // Past the freshness window: the older list answers, and a refresh starts.
      expect((yield* cache.get("/repo")).files).toEqual(["file-1.ts"]);
      yield* Effect.yieldNow;
      expect(loads).toBe(2);
      expect((yield* cache.get("/repo")).files).toEqual(["file-2.ts"]);
      // A list too old to show waits for a fresh one.
      yield* TestClock.adjust("2 minutes");
      expect((yield* cache.get("/repo")).files).toEqual(["file-3.ts"]);
    }).pipe(Effect.scoped),
  );

  it.effect("drops a list too old to show once nobody asks for it", () =>
    Effect.gen(function* () {
      const evicted: Array<string> = [];
      const cache = yield* makeLocalChangesCache(
        (key: string) => Effect.succeed(listed([`${key}/a.ts`])),
        (key) => evicted.push(key),
      );
      yield* cache.get("/old");
      yield* TestClock.adjust("30 seconds");
      yield* cache.get("/young");
      yield* TestClock.adjust("40 seconds");
      expect(evicted).toEqual(["/old"]);
      yield* TestClock.adjust("1 minute");
      expect(evicted).toEqual(["/old", "/young"]);
    }).pipe(Effect.scoped),
  );

  it.effect("shows a failure on the next read instead of an older list", () =>
    Effect.gen(function* () {
      let fail = false;
      const cache = yield* makeLocalChangesCache((_key: string) =>
        fail ? Effect.fail("status failed") : Effect.succeed(listed(["a.ts"])),
      );
      yield* cache.get("/repo");
      fail = true;
      yield* cache.invalidate(() => true);
      expect(yield* cache.get("/repo").pipe(Effect.flip)).toBe("status failed");
    }).pipe(Effect.scoped),
  );
});

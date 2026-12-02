// @effect-diagnostics nodeBuiltinImport:off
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
    expect(pathsInProject(paths, "x")).toEqual(["a.ts", "new"]);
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
      // A repository inside a new folder is its own, so it is not read.
      NodeFS.mkdirSync(`${cwd}/src/new/vendor/.git`, { recursive: true });
      NodeFS.writeFileSync(`${cwd}/src/new/vendor/c.ts`, "");
      const changes = yield* readLocalChanges(path, cwd, [
        "src/edited.ts",
        "src/gone.ts",
        "src/new",
      ]);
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
    }).pipe(Effect.provide(NodeServices.layer)),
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

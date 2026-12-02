import { assert, it } from "@effect/vitest";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { forgettableRefs, make, REF_BATCH_TTL } from "./PluginRefBatches.ts";

const batch = (id: number, cwd: string, refNames: ReadonlyArray<string>) => ({
  id,
  root: cwd,
  cwd,
  refNames,
  createdAt: 0,
});

it("forgets a closed batch's branches except picked ones and those another open batch holds", () => {
  const a = batch(1, "/repo", ["u/a1", "u/a2", "u/shared"]);
  const b = batch(2, "/repo", ["u/b1", "u/shared"]);
  const c = batch(3, "/repo/wt", ["u/c1"]);
  assert.deepStrictEqual(forgettableRefs([a], [a, b, c], new Set(["u/a1"])), [
    { root: "/repo", cwd: "/repo", refNames: ["u/a2"] },
  ]);
  // Batches of one checkout forget together; each checkout forgets its own.
  assert.deepStrictEqual(forgettableRefs([a, b, c], [a, b, c], new Set()), [
    { root: "/repo", cwd: "/repo", refNames: ["u/a1", "u/a2", "u/shared", "u/b1"] },
    { root: "/repo/wt", cwd: "/repo/wt", refNames: ["u/c1"] },
  ]);
  assert.deepStrictEqual(forgettableRefs([c], [a, c], new Set(["u/c1"])), []);
  // A checkout with its own refs forgets its copy whatever another checkout's batch holds.
  const d = batch(4, "/other", ["u/d1", "u/shared"]);
  assert.deepStrictEqual(forgettableRefs([a], [a, d], new Set()), [
    { root: "/repo", cwd: "/repo", refNames: ["u/a1", "u/a2", "u/shared"] },
  ]);
});

it.effect("closes the batches holding a pick, keeps picks for good, and expires the rest", () =>
  Effect.gen(function* () {
    const batches = yield* make;
    yield* batches.record({ root: "/repo", cwd: "/repo", refNames: ["u/a1", "u/a2"] });
    yield* batches.record({ root: "/repo", cwd: "/repo/wt", refNames: ["u/b1", "u/b2"] });
    // A branch no batch holds closes nothing, but stays held.
    assert.deepStrictEqual(yield* batches.pick("u/c1"), []);
    assert.deepStrictEqual(yield* batches.pick("u/a1"), [
      { root: "/repo", cwd: "/repo", refNames: ["u/a2"] },
    ]);
    // A closed batch is gone: picking its other branch later forgets nothing, and a forget still
    // waiting for its turn keeps it.
    assert.deepStrictEqual(yield* batches.pick("u/a2"), []);
    assert.deepStrictEqual(
      yield* batches.retained({ root: "/repo", cwd: "/repo", refNames: ["u/a2", "u/x"] }),
      ["u/x"],
    );

    yield* TestClock.adjust(Duration.subtract(REF_BATCH_TTL, Duration.seconds(1)));
    yield* batches.record({ root: "/repo", cwd: "/repo", refNames: ["u/c1", "u/c2"] });
    assert.deepStrictEqual(yield* batches.expire(), []);
    yield* TestClock.adjust(Duration.seconds(1));
    assert.deepStrictEqual(yield* batches.expire(), [
      { root: "/repo", cwd: "/repo/wt", refNames: ["u/b1", "u/b2"] },
    ]);
    yield* TestClock.adjust(REF_BATCH_TTL);
    assert.deepStrictEqual(yield* batches.expire(), [
      { root: "/repo", cwd: "/repo", refNames: ["u/c2"] },
    ]);
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

import { VcsPluginManifest } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import { makePluginReview } from "./pluginReview.ts";

const manifest = Schema.decodeSync(VcsPluginManifest)({
  protocol: "t3-plugin/1",
  kind: "vcs",
  id: "memo",
  label: "Memo",
  check: ["memo", "check"],
  detect: { markers: [".memo"] },
  commands: {
    status: ["memo", "status"],
    diff: ["memo", "diff"],
    listRefs: ["memo", "refs"],
    diffBranch: ["memo", "branch-diff", "{baseRef}"],
    findMergeBase: ["memo", "merge-base", "{baseRef}"],
    listChangedFiles: ["memo", "changed"],
    readFile: ["memo", "show", "{revision}", "{path}"],
  },
});

const patchOf = (line: string) =>
  ["diff --git a/f b/f", "--- a/f", "+++ b/f", "@@ -1 +1 @@", "-old", `+${line}`, ""].join("\n");

/** A plugin over an in-memory checkout; with `hold` set, the next `listRefs` waits for release. */
const memoPlugin = Effect.fn("memoPlugin")(function* (marked: boolean) {
  const state = {
    line: "first",
    revision: "r1",
    base: "base",
    diffRuns: 0,
    mergeBases: 0,
    hold: false,
    holdPatch: false,
  };
  const heldRefs = yield* Deferred.make<void>();
  const refsAsked = yield* Deferred.make<void>();
  const heldPatch = yield* Deferred.make<void>();
  const patchAsked = yield* Deferred.make<void>();
  // Defined for any manifest that offers a view.
  const review = (yield* makePluginReview({
    manifest,
    reportError: () => Effect.void,
    readPatch: (_cwd, target) =>
      Effect.suspend(() =>
        state.holdPatch
          ? Effect.sync(() => (state.holdPatch = false)).pipe(
              Effect.andThen(Deferred.succeed(patchAsked, undefined)),
              Effect.andThen(Deferred.await(heldPatch)),
            )
          : Effect.void,
      ).pipe(
        Effect.andThen(
          Effect.sync(() => {
            if (target.kind === "working-tree") state.diffRuns++;
            return patchOf(state.line);
          }),
        ),
      ),
    readFileAt: (_cwd, revision) => Effect.succeed(`at ${revision}\n`),
    readCheckoutFile: () => Effect.sync(() => `${state.line}\n`),
    checkoutRevision: () => Effect.sync(() => state.revision),
    findMergeBase: () => Effect.sync(() => (state.mergeBases++, state.base)),
    listCommits: () => Effect.die("unused"),
    listRefs: () =>
      Effect.suspend(() =>
        !state.hold
          ? Effect.void
          : Effect.sync(() => (state.hold = false)).pipe(
              Effect.andThen(Deferred.succeed(refsAsked, undefined)),
              Effect.andThen(Deferred.await(heldRefs)),
            ),
      ).pipe(Effect.as([{ name: "main", default: marked }])),
  }))!;
  return { review, state, heldRefs, refsAsked, heldPatch, patchAsked };
});

const branchPreview = { cwd: "/repo", sourceKind: "branch-range" as const, metadataOnly: true };

it.effect("a file read made while a preview waits for its base sees the edit before it", () =>
  // With a default, the file is read against the base the client knows; without one, Changes
  // shows the uncommitted changes.
  Effect.forEach([true, false], (marked) =>
    Effect.gen(function* () {
      const { review, state, heldRefs, refsAsked } = yield* memoPlugin(marked);
      yield* review.getDiffPreview(branchPreview);

      state.line = "second";
      state.hold = true;
      const refreshing = yield* Effect.forkChild(review.getDiffPreview(branchPreview));
      yield* Deferred.await(refsAsked);
      const file = yield* review.getDiffPreview({
        cwd: "/repo",
        ...(marked ? { baseRef: "main" } : {}),
        sourceKind: "branch-range",
        file: { sourceKind: "branch-range", path: "f", previousPath: null },
      });
      assert.include(file.sources[0]!.diff, "+second", `default marked: ${marked}`);
      yield* Deferred.succeed(heldRefs, undefined);
      yield* Fiber.join(refreshing);
    }),
  ),
);

it.effect("unchanged lines read meanwhile come from the checkout's new revision", () =>
  Effect.gen(function* () {
    const { review, state, heldRefs, refsAsked } = yield* memoPlugin(false);
    // Without a base, Changes shows and expands the uncommitted changes.
    const expand = review.getDiffFileContents({
      cwd: "/repo",
      sourceKind: "branch-range",
      changeType: "change",
      baseRef: null,
      headRef: null,
      oldPath: "f",
      newPath: "f",
    });
    yield* review.getDiffPreview(branchPreview);
    assert.strictEqual((yield* expand).oldContents, "at r1\n");

    state.revision = "r2";
    state.hold = true;
    const refreshing = yield* Effect.forkChild(review.getDiffPreview(branchPreview));
    yield* Deferred.await(refsAsked);
    assert.strictEqual((yield* expand).oldContents, "at r2\n");
    yield* Deferred.succeed(heldRefs, undefined);
    yield* Fiber.join(refreshing);
  }),
);

it.effect("a preview of both views reads the uncommitted changes once", () =>
  Effect.gen(function* () {
    const { review, state } = yield* memoPlugin(false);
    const preview = yield* review.getDiffPreview({ cwd: "/repo", metadataOnly: true });
    assert.deepStrictEqual(
      preview.sources.map((source) => source.kind),
      ["working-tree", "branch-range"],
    );
    yield* review.getDiffPreview({
      cwd: "/repo",
      sourceKind: "working-tree",
      file: { sourceKind: "working-tree", path: "f", previousPath: null },
    });
    assert.strictEqual(state.diffRuns, 1);
  }),
);

it.effect("the files of a Changes view share one merge base until it refreshes", () =>
  Effect.gen(function* () {
    const { review, state } = yield* memoPlugin(true);
    const expand = (path: string) =>
      review.getDiffFileContents({
        cwd: "/repo",
        sourceKind: "branch-range",
        changeType: "change",
        baseRef: "main",
        headRef: null,
        oldPath: path,
        newPath: path,
      });
    assert.strictEqual((yield* expand("f")).oldContents, "at base\n");
    yield* expand("g");
    assert.strictEqual(state.mergeBases, 1);
    // A refresh may follow a commit or a pull that moved where the branch left its base.
    yield* review.getDiffPreview(branchPreview);
    yield* expand("f");
    assert.strictEqual(state.mergeBases, 2);
    // So may a file's read that found its cached patch gone and ran diffBranch again.
    yield* TestClock.adjust("2 minutes");
    yield* review.getDiffPreview({
      cwd: "/repo",
      baseRef: "main",
      sourceKind: "branch-range",
      file: { sourceKind: "branch-range", path: "f", previousPath: null },
    });
    yield* expand("f");
    assert.strictEqual(state.mergeBases, 3);
  }),
);

it.effect("an expansion while a patch is read does not keep the revision from before it", () =>
  // Changes starts from the merge base; Uncommitted from the checkout's revision.
  Effect.forEach(["branch-range", "working-tree"] as const, (sourceKind) =>
    Effect.gen(function* () {
      const { review, state, heldPatch, patchAsked } = yield* memoPlugin(true);
      const baseRef = sourceKind === "branch-range" ? "main" : null;
      const expand = review.getDiffFileContents({
        cwd: "/repo",
        sourceKind,
        changeType: "change",
        baseRef,
        headRef: null,
        oldPath: "f",
        newPath: "f",
      });
      const [before, after] = sourceKind === "branch-range" ? ["base", "moved"] : ["r1", "r2"];
      state.holdPatch = true;
      const reading = yield* Effect.forkChild(
        review.getDiffPreview({
          cwd: "/repo",
          ...(baseRef === null ? {} : { baseRef }),
          sourceKind,
          file: { sourceKind, path: "f", previousPath: null },
        }),
      );
      yield* Deferred.await(patchAsked);
      assert.strictEqual((yield* expand).oldContents, `at ${before}\n`, sourceKind);
      // The checkout moves on while the patch is read; the patch is from after the move.
      if (sourceKind === "branch-range") state.base = after;
      else state.revision = after;
      yield* Deferred.succeed(heldPatch, undefined);
      yield* Fiber.join(reading);
      assert.strictEqual((yield* expand).oldContents, `at ${after}\n`, sourceKind);
    }),
  ),
);

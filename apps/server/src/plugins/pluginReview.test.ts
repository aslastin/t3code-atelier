import { VcsPluginManifest } from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Schema from "effect/Schema";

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
    refList: ["memo", "refs"],
    branchDiff: ["memo", "branch-diff", "{baseRef}"],
  },
});

const patchOf = (line: string) =>
  ["diff --git a/f b/f", "--- a/f", "+++ b/f", "@@ -1 +1 @@", "-old", `+${line}`, ""].join("\n");

it.effect("a file read made while a preview waits for its base sees the edit before it", () =>
  Effect.gen(function* () {
    let line = "first";
    let refLists = 0;
    const heldRefs = yield* Deferred.make<void>();
    const refsAsked = yield* Deferred.make<void>();
    // Defined for any manifest that offers a view.
    const review = (yield* makePluginReview({
      manifest,
      reportError: () => Effect.void,
      readPatch: () => Effect.sync(() => patchOf(line)),
      readFileAt: () => Effect.die("unused"),
      readCheckoutFile: () => Effect.die("unused"),
      checkoutRevision: () => Effect.die("unused"),
      mergeBase: () => Effect.die("unused"),
      listCommits: () => Effect.die("unused"),
      listRefs: () =>
        Effect.suspend(() =>
          ++refLists === 1
            ? Effect.void
            : Deferred.succeed(refsAsked, undefined).pipe(Effect.andThen(Deferred.await(heldRefs))),
        ).pipe(Effect.as([{ name: "main", default: true }])),
    }))!;
    const preview = { cwd: "/repo", sourceKind: "branch-range" as const, metadataOnly: true };
    yield* review.getDiffPreview(preview);

    line = "second";
    const refreshing = yield* Effect.forkChild(review.getDiffPreview(preview));
    yield* Deferred.await(refsAsked);
    // The client asks for the file against the base it already knows, as the panel does.
    const file = yield* review.getDiffPreview({
      cwd: "/repo",
      baseRef: "main",
      sourceKind: "branch-range",
      file: { sourceKind: "branch-range", path: "f", previousPath: null },
    });
    assert.include(file.sources[0]!.diff, "+second");
    yield* Deferred.succeed(heldRefs, undefined);
    yield* Fiber.join(refreshing);
  }),
);

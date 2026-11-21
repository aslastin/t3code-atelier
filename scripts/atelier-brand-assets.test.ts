import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { applyWebBrandAssets } from "./apply-web-brand-assets.ts";

it.layer(NodeServices.layer)("atelier-brand-assets", (it) => {
  // Atelier fork: production builds, including the boot splash, use the Atelier icon.
  it.effect("copies the Atelier icon into production web builds", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const repoRoot = yield* path.fromFileUrl(new URL("..", import.meta.url));
      const targetDirectory = yield* fs.makeTempDirectoryScoped({
        prefix: "atelier-brand-assets-",
      });

      yield* applyWebBrandAssets("production", targetDirectory);

      assert.deepStrictEqual(
        yield* fs.readFile(path.join(targetDirectory, "apple-touch-icon.png")),
        yield* fs.readFile(path.join(repoRoot, "assets/atelier/atelier-web-apple-touch-180.png")),
      );
    }),
  );
});

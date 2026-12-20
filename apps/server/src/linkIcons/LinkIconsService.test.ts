import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as LinkIcons from "./LinkIconsService.ts";
import { linkIconsDir } from "./linkIconsDir.ts";

const layerTest = LinkIcons.layer.pipe(
  Layer.provideMerge(
    Layer.mergeAll(
      ServerSettings.ServerSettingsService.layerTest(),
      ServerConfig.ServerConfig.layerTest(process.cwd(), { prefix: "t3-link-icons-test-" }),
    ),
  ),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);

const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 13]).toString(
  "base64",
);
const svg = Buffer.from(
  '<?xml version="1.0"?>\n<?xml-stylesheet href="icon.css"?>\n<svg xmlns="http://www.w3.org/2000/svg"/>',
).toString("base64");

const listIcons = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const { stateDir } = yield* ServerConfig.ServerConfig;
  const entries = yield* fs.readDirectory(linkIconsDir(stateDir, yield* Path.Path));
  return entries.filter((entry) => entry !== "notes.txt").toSorted();
});

describe("LinkIconsService", () => {
  it.effect("keeps one file per rule through add, edit and delete", () =>
    Effect.gen(function* () {
      const linkIcons = yield* LinkIcons.LinkIconsService;
      const settings = yield* ServerSettings.ServerSettingsService;

      const added = yield* linkIcons.save({
        pattern: "https://Example.com/x/?tab=1",
        image: { data: png },
      });
      expect(added.rules).toEqual([
        { pattern: "example.com/x", file: expect.stringMatching(/\.png$/) },
      ]);
      yield* linkIcons.save({ pattern: "*.example.com", image: { data: svg } });
      expect(yield* listIcons).toHaveLength(2);
      // A file the service did not write stays through every change below.
      const fs = yield* FileSystem.FileSystem;
      const notes = (yield* Path.Path).join(
        linkIconsDir((yield* ServerConfig.ServerConfig).stateDir, yield* Path.Path),
        "notes.txt",
      );
      yield* fs.writeFileString(notes, "kept");

      // A new pattern keeps the icon and the rule's place; a new image replaces the old file.
      const renamed = yield* linkIcons.save({
        pattern: "example.com/y",
        replacePattern: "example.com/x",
      });
      expect(renamed.rules.map((rule) => rule.pattern)).toEqual(["example.com/y", "*.example.com"]);
      expect(renamed.rules[0]!.file).toBe(added.rules[0]!.file);
      const reimaged = yield* linkIcons.save({ pattern: "example.com/y", image: { data: svg } });
      expect(reimaged.rules[0]!.file).toMatch(/\.svg$/);
      expect(yield* listIcons).toEqual(reimaged.rules.map((rule) => rule.file).toSorted());

      const removed = yield* linkIcons.remove({ pattern: "example.com/y/" });
      expect(removed.rules.map((rule) => rule.pattern)).toEqual(["*.example.com"]);
      expect(yield* listIcons).toEqual([removed.rules[0]!.file]);
      // Removing a rule that is not there writes nothing and deletes nothing.
      yield* linkIcons.remove({ pattern: "absent.example.com" });
      expect(yield* listIcons).toEqual([removed.rules[0]!.file]);
      expect(yield* fs.readFileString(notes)).toBe("kept");
      expect((yield* settings.getSettings).linkIcons).toEqual(removed.rules);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("refuses a rule without an image and bytes that are not one of the image types", () =>
    Effect.gen(function* () {
      const linkIcons = yield* LinkIcons.LinkIconsService;
      const missing = yield* linkIcons.save({ pattern: "example.com" }).pipe(Effect.flip);
      expect(missing.reason).toBe("image-required");
      const html = yield* linkIcons
        .save({
          pattern: "example.com",
          image: { data: Buffer.from("<html><svg></svg></html>").toString("base64") },
        })
        .pipe(Effect.flip);
      expect(html.reason).toBe("image-type");
      const pattern = yield* linkIcons
        .save({ pattern: "a*b.example.com", image: { data: png } })
        .pipe(Effect.flip);
      expect(pattern.reason).toBe("invalid-pattern");
      expect((yield* (yield* ServerSettings.ServerSettingsService).getSettings).linkIcons).toEqual(
        [],
      );
    }).pipe(Effect.provide(layerTest)),
  );
});

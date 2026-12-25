import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import { LINK_ICON_MAX_BYTES } from "@t3tools/contracts";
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
  it.effect("keeps one file per icon through add, edit and delete", () =>
    Effect.gen(function* () {
      const linkIcons = yield* LinkIcons.LinkIconsService;
      const settings = yield* ServerSettings.ServerSettingsService;

      const added = yield* linkIcons.save({
        patterns: ["https://Example.com/x/?tab=1", "other.org", "*.third.net"],
        image: { data: png },
      });
      expect(added.icons).toEqual([
        {
          patterns: ["example.com/x", "other.org", "*.third.net"],
          file: expect.stringMatching(/\.png$/),
        },
      ]);
      yield* linkIcons.save({ patterns: ["github.com/*/issues"], image: { data: svg } });
      expect(yield* listIcons).toHaveLength(2);
      // A file the service did not write stays through every change below.
      const fs = yield* FileSystem.FileSystem;
      const notes = (yield* Path.Path).join(
        linkIconsDir((yield* ServerConfig.ServerConfig).stateDir, yield* Path.Path),
        "notes.txt",
      );
      yield* fs.writeFileString(notes, "kept");

      // New sites keep the icon's file and its place; a new image replaces the old file.
      const edited = yield* linkIcons.save({
        patterns: ["example.com/y", "other.org"],
        editing: ["example.com/x", "other.org", "*.third.net"],
      });
      expect(edited.icons.map((icon) => icon.patterns)).toEqual([
        ["example.com/y", "other.org"],
        ["github.com/*/issues"],
      ]);
      expect(edited.icons[0]!.file).toBe(added.icons[0]!.file);
      const reimaged = yield* linkIcons.save({
        patterns: ["example.com/y", "other.org"],
        editing: ["example.com/y", "other.org"],
        image: { data: svg },
      });
      expect(reimaged.icons[0]!.file).toMatch(/\.svg$/);
      expect(yield* listIcons).toEqual(reimaged.icons.map((icon) => icon.file).toSorted());

      // Removing one site keeps the icon; removing its last one deletes the icon and its file.
      const one = yield* linkIcons.remove({ patterns: ["example.com/y/"] });
      expect(one.icons.map((icon) => icon.patterns)).toEqual([
        ["other.org"],
        ["github.com/*/issues"],
      ]);
      expect(one.icons[0]!.file).toBe(reimaged.icons[0]!.file);
      const removed = yield* linkIcons.remove({ patterns: ["other.org", "absent.example.com"] });
      expect(removed.icons.map((icon) => icon.patterns)).toEqual([["github.com/*/issues"]]);
      expect(yield* listIcons).toEqual([removed.icons[0]!.file]);
      // Removing a site that is not there writes nothing and deletes nothing.
      yield* linkIcons.remove({ patterns: ["absent.example.com"] });
      expect(yield* listIcons).toEqual([removed.icons[0]!.file]);
      expect(yield* fs.readFileString(notes)).toBe("kept");
      expect((yield* settings.getSettings).linkIcons).toEqual(removed.icons);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("refuses a site another icon has, a repeated site, a bad pattern or image", () =>
    Effect.gen(function* () {
      const linkIcons = yield* LinkIcons.LinkIconsService;
      const missing = yield* linkIcons.save({ patterns: ["example.com"] }).pipe(Effect.flip);
      expect(missing.reason).toBe("image-required");
      const html = yield* linkIcons
        .save({
          patterns: ["example.com"],
          image: { data: Buffer.from("<html><svg></svg></html>").toString("base64") },
        })
        .pipe(Effect.flip);
      expect(html.reason).toBe("image-type");
      for (const pattern of ["a*b.example.com", "example.com/a*"]) {
        const refused = yield* linkIcons
          .save({ patterns: ["example.com", pattern], image: { data: png } })
          .pipe(Effect.flip);
        expect(refused).toMatchObject({ reason: "invalid-pattern", pattern });
      }
      const repeated = yield* linkIcons
        .save({ patterns: ["example.com", "Example.com/"], image: { data: png } })
        .pipe(Effect.flip);
      expect(repeated).toMatchObject({ reason: "duplicate-pattern", pattern: "example.com" });

      const saved = yield* linkIcons.save({
        patterns: ["github.com", "gitlab.com"],
        image: { data: png },
      });
      const taken = yield* linkIcons
        .save({ patterns: ["example.com", "gitlab.com/"], image: { data: png } })
        .pipe(Effect.flip);
      expect(taken).toMatchObject({
        reason: "pattern-taken",
        pattern: "gitlab.com",
        takenBy: "github.com",
      });
      // An edit may keep its own sites, but not take another icon's.
      yield* linkIcons.save({ patterns: ["example.com"], image: { data: svg } });
      const takenByEdit = yield* linkIcons
        .save({ patterns: ["example.com", "github.com"], editing: ["example.com"] })
        .pipe(Effect.flip);
      expect(takenByEdit).toMatchObject({ reason: "pattern-taken", pattern: "github.com" });
      const icons = (yield* (yield* ServerSettings.ServerSettingsService).getSettings).linkIcons;
      expect(icons.map((icon) => icon.patterns)).toEqual([
        ["github.com", "gitlab.com"],
        ["example.com"],
      ]);
      expect(icons[0]).toEqual(saved.icons[0]);
      expect(yield* listIcons).toEqual(icons.map((icon) => icon.file).toSorted());
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("imports a set: keeps or moves sites other icons have and skips bad icons", () =>
    Effect.gen(function* () {
      const linkIcons = yield* LinkIcons.LinkIconsService;
      yield* linkIcons.save({ patterns: ["example.com", "other.org/x"], image: { data: png } });
      const before = yield* linkIcons.save({ patterns: ["github.com"], image: { data: png } });
      const tooLarge = Buffer.alloc(LINK_ICON_MAX_BYTES + 1, 0x20).toString("base64");
      const set = [
        { patterns: ["Example.com/", "wiki.example.org"], image: { data: svg } },
        { patterns: ["github.com"], image: { data: svg } },
        {
          patterns: ["*.example.org", "a*b.example.org", "WIKI.example.org"],
          image: { data: svg },
        },
        { patterns: ["*.EXAMPLE.org/"], image: { data: png } },
        { patterns: ["a*b.example.org"], image: { data: png } },
        { patterns: ["big.example.org"], image: { data: tooLarge } },
        {
          patterns: ["html.example.org"],
          image: { data: Buffer.from("<html/>").toString("base64") },
        },
      ];

      const kept = yield* linkIcons.importIcons({ icons: set, replaceExisting: false });
      expect(kept.outcomes).toEqual([
        { patterns: ["wiki.example.org"], outcome: "added" },
        { patterns: [], outcome: "kept" },
        { patterns: ["*.example.org"], outcome: "added" },
        { patterns: [], outcome: "skipped", reason: "duplicate-pattern" },
        { patterns: [], outcome: "skipped", reason: "invalid-pattern" },
        { patterns: [], outcome: "skipped", reason: "image-too-large" },
        { patterns: [], outcome: "skipped", reason: "image-type" },
      ]);
      expect(kept.icons.map((icon) => icon.patterns)).toEqual([
        ["example.com", "other.org/x"],
        ["github.com"],
        ["wiki.example.org"],
        ["*.example.org"],
      ]);
      expect(kept.icons.slice(0, 2)).toEqual(before.icons);

      // Replace moves the sites; an icon left without sites goes with its file.
      const replaced = yield* linkIcons.importIcons({
        icons: [
          { patterns: ["example.com", "new.example.net"], image: { data: svg } },
          { patterns: ["github.com"], image: { data: svg } },
        ],
        replaceExisting: true,
      });
      expect(replaced.outcomes).toEqual([
        { patterns: ["example.com", "new.example.net"], outcome: "replaced" },
        { patterns: ["github.com"], outcome: "replaced" },
      ]);
      expect(replaced.icons.map((icon) => icon.patterns)).toEqual([
        ["other.org/x"],
        ["wiki.example.org"],
        ["*.example.org"],
        ["example.com", "new.example.net"],
        ["github.com"],
      ]);
      expect(replaced.icons[0]!.file).toBe(kept.icons[0]!.file);
      expect(replaced.icons[4]!.file).toMatch(/\.svg$/);
      expect(yield* listIcons).toEqual(replaced.icons.map((icon) => icon.file).toSorted());

      const nothing = yield* linkIcons.importIcons({ icons: set.slice(4), replaceExisting: true });
      expect(nothing.icons).toEqual(replaced.icons);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "exports every icon with its image, and lists the sites of one whose file is gone",
    () =>
      Effect.gen(function* () {
        const linkIcons = yield* LinkIcons.LinkIconsService;
        yield* linkIcons.save({ patterns: ["example.com", "other.org"], image: { data: png } });
        const saved = yield* linkIcons.save({
          patterns: ["example.com/*/b"],
          image: { data: svg },
        });
        const exported = yield* linkIcons.exportIcons;
        expect(exported).toEqual({
          icons: [
            { patterns: ["example.com", "other.org"], image: { data: png } },
            { patterns: ["example.com/*/b"], image: { data: svg } },
          ],
          missing: [],
        });

        const fs = yield* FileSystem.FileSystem;
        const dir = linkIconsDir((yield* ServerConfig.ServerConfig).stateDir, yield* Path.Path);
        yield* fs.remove((yield* Path.Path).join(dir, saved.icons[1]!.file));
        expect(yield* linkIcons.exportIcons).toEqual({
          icons: [{ patterns: ["example.com", "other.org"], image: { data: png } }],
          missing: ["example.com/*/b"],
        });
      }).pipe(Effect.provide(layerTest)),
  );
});

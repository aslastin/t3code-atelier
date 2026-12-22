import { LINK_ICON_MAX_BYTES } from "@t3tools/contracts";
import JSZip from "jszip";
import { describe, expect, it } from "vite-plus/test";

import {
  LINK_ICON_SET_MAX_ENTRIES,
  readLinkIconFolder,
  readLinkIconSet,
  readLinkIconZip,
  writeLinkIconSet,
} from "./linkIconSet";

const png = (seed: number) =>
  Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, seed]);
const svg = new TextEncoder().encode('<svg xmlns="http://www.w3.org/2000/svg"/>');

async function zipOf(
  files: Record<string, Uint8Array | string>,
  build?: (zip: JSZip) => void,
): Promise<ArrayBuffer> {
  const zip = new JSZip();
  for (const [name, content] of Object.entries(files)) zip.file(name, content);
  build?.(zip);
  const bytes = await zip.generateAsync({ type: "uint8array", platform: "UNIX" });
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

const manifest = (rules: ReadonlyArray<{ match: string; file: string }>) =>
  JSON.stringify({ version: 1, rules });

async function readZip(files: Record<string, Uint8Array | string>, build?: (zip: JSZip) => void) {
  return readLinkIconSet(await readLinkIconZip(await zipOf(files, build)));
}

const outcome = (rules: Awaited<ReturnType<typeof readLinkIconSet>>["rules"]) =>
  rules.map((rule) => [rule.match, rule.pattern, rule.skip]);

describe("link icon sets", () => {
  it("reads back the rules and images it exported", async () => {
    const rules = [
      { pattern: "example.com", bytes: png(1) },
      { pattern: "example.com/x", bytes: svg },
      { pattern: "*.example.com", bytes: png(2) },
      { pattern: "example.com_x", bytes: png(3) },
    ];
    const archive = await writeLinkIconSet(rules);
    const set = await readLinkIconSet(
      await readLinkIconZip(archive.buffer.slice(0) as ArrayBuffer),
    );
    expect(set.manifest).toBe(true);
    expect(set.rules.map((rule) => ({ pattern: rule.pattern, bytes: rule.bytes }))).toEqual(rules);
    expect(set.rules.map((rule) => rule.file)).toEqual([
      "example.com.png",
      "example.com_x.svg",
      "_.example.com.png",
      "example.com_x.png",
    ]);
  });

  it("never reads a file outside the set and skips each bad rule with its reason", async () => {
    const set = await readZip(
      {
        "icons/manifest.json": manifest([
          { match: "a.example.com", file: "../x.png" },
          { match: "b.example.com", file: "/etc/x.png" },
          { match: "c.example.com", file: "C:\\x.png" },
          { match: "d.example.com", file: "img/../ok.png" },
          { match: "e.example.com", file: "link.png" },
          { match: "f.example.com", file: "absent.png" },
          { match: "a*b.example.com", file: "ok.png" },
          { match: "g.example.com", file: "big.png" },
          { match: "h.example.com", file: "notes.txt" },
          { match: "Example.com/", file: "./img/ok.png" },
          { match: "example.com", file: "ok.png" },
          { match: "i.example.com", file: "escaped.png" },
        ]),
        "icons/ok.png": png(1),
        "icons/img/ok.png": png(2),
        "icons/big.png": new Uint8Array(LINK_ICON_MAX_BYTES + 1),
        "icons/notes.txt": "not an image",
        "x.png": png(3),
      },
      (zip) => {
        zip.file("icons/link.png", "../x.png", { unixPermissions: 0o120777 });
        zip.file("../escaped.png", png(4));
      },
    );
    expect(outcome(set.rules)).toEqual([
      ["a.example.com", "a.example.com", "file-outside"],
      ["b.example.com", "b.example.com", "file-outside"],
      ["c.example.com", "c.example.com", "file-outside"],
      ["d.example.com", "d.example.com", "file-outside"],
      ["e.example.com", "e.example.com", "file-outside"],
      ["f.example.com", "f.example.com", "file-missing"],
      ["a*b.example.com", null, "invalid-pattern"],
      ["g.example.com", "g.example.com", "image-too-large"],
      ["h.example.com", "h.example.com", "image-type"],
      ["Example.com/", "example.com", null],
      ["example.com", "example.com", "duplicate"],
      ["i.example.com", "i.example.com", "file-missing"],
    ]);
    expect(set.rules[9]!.bytes).toEqual(png(2));
  });

  it("never uses an archive entry whose name climbs out, even one that lands on a real entry", async () => {
    const real = manifest([{ match: "outside.com", file: "outside.com.svg" }]);
    // JSZip resolves `../outside.com.svg` onto the earlier entry; neither may give the icon.
    await expect(
      readZip({ "manifest.json": real, "outside.com.svg": svg }, (zip) => {
        zip.file("../outside.com.svg", png(9));
      }),
    ).rejects.toMatchObject({ code: "same-path" });
    await expect(
      readZip({ "manifest.json": real, "github.com.svg": svg }, (zip) => {
        zip.file("../manifest.json", manifest([{ match: "evil.com", file: "x.png" }]));
      }),
    ).rejects.toMatchObject({ code: "same-path" });
    // Without its manifest, the set would turn into rules for every image in it.
    await expect(
      readZip({ "github.com.svg": svg }, (zip) => {
        zip.file("../manifest.json", manifest([{ match: "evil.com", file: "x.png" }]));
      }),
    ).rejects.toMatchObject({ code: "manifest-outside" });
    await expect(
      readZip({ "github.com.svg": svg }, (zip) => {
        zip.file("manifest.json", real, { unixPermissions: 0o120777 });
      }),
    ).rejects.toMatchObject({ code: "manifest-outside" });
    await expect(
      readZip({ ".\\manifest.json": manifest([]), "manifest.json": real, "outside.com.svg": svg }),
    ).rejects.toMatchObject({ code: "same-path" });
    const absolute = await readZip({ "manifest.json": real, "outside.com.svg": svg }, (zip) => {
      zip.file("/abs.example.com.png", png(8));
    });
    expect(outcome(absolute.rules)).toEqual([["outside.com", "outside.com", null]]);
  });

  it("refuses an archive where a later entry gives a climbed one back its clean name", async () => {
    // A directory mode without a trailing slash makes JSZip store `x.png/`, yet it still writes the
    // entry's original name onto `x.png`, which by then holds the bytes of `../x.png`.
    const archive = new Uint8Array(
      await zipOf(
        { "manifest.json": manifest([{ match: "a.com", file: "x.png" }]), "x.png": png(1) },
        (zip) => {
          zip.file("../x.png", png(9));
          zip.file("x.pn", "", { unixPermissions: 0o040755 });
        },
      ),
    );
    const from = new TextEncoder().encode("x.pn/");
    const to = new TextEncoder().encode("x.png");
    const view = new DataView(archive.buffer);
    for (let at = 0; at <= archive.length - from.length; at++) {
      if (from.every((byte, index) => archive[at + index] === byte)) archive.set(to, at);
      // Clear the DOS directory bit, so only the Unix mode says "directory".
      if (view.getUint32(at, true) === 0x02014b50 && view.getUint16(at + 28, true) === 5) {
        view.setUint8(at + 38, view.getUint8(at + 38) & ~0x10);
      }
    }
    await expect(readLinkIconZip(archive.buffer)).rejects.toMatchObject({ code: "same-path" });
  });

  it("finds a file whose name macOS wrote decomposed", async () => {
    const set = await readZip({
      "manifest.json": manifest([{ match: "a.com", file: "й.png".normalize("NFC") }]),
      ["й.png".normalize("NFD")]: png(1),
    });
    expect(outcome(set.rules)).toEqual([["a.com", "a.com", null]]);
  });

  it("takes the root from the folder that holds manifest.json and ignores archiver litter", async () => {
    const set = await readZip({
      "team/manifest.json": manifest([{ match: "example.com", file: "e.png" }]),
      "team/e.png": png(1),
      "team/.DS_Store": "x",
      "__MACOSX/team/._e.png": "x",
    });
    expect(outcome(set.rules)).toEqual([["example.com", "example.com", null]]);
  });

  it("makes a host rule of each image named after a host when there is no manifest", async () => {
    const set = await readZip({
      "github.com.png": png(1),
      "docs/Example.COM.svg": svg,
      "_.example.org.png": png(2),
      "readme.txt": "ignored",
    });
    expect(outcome(set.rules)).toEqual([
      ["_.example.org", "_.example.org", null],
      ["Example.COM", "example.com", null],
      ["github.com", "github.com", null],
    ]);
  });

  it("refuses a damaged manifest, an archive past its limits and a zip bomb", async () => {
    await expect(readZip({ "manifest.json": "{" })).rejects.toMatchObject({
      code: "manifest-invalid",
    });
    await expect(readZip({ "manifest.json": '{"version":2,"rules":[]}' })).rejects.toMatchObject({
      code: "manifest-invalid",
    });
    const many = Object.fromEntries(
      Array.from({ length: LINK_ICON_SET_MAX_ENTRIES + 1 }, (_, index) => [`${index}.png`, "x"]),
    );
    await expect(readZip(many)).rejects.toMatchObject({ code: "too-many-entries" });
    await expect(
      readLinkIconZip(
        await zipOf({}, (zip) =>
          zip.file("bomb.png", new Uint8Array(4 * 1024 * 1024), { compression: "DEFLATE" }),
        ),
      ),
    ).rejects.toMatchObject({ code: "too-large" });
    await expect(readLinkIconZip(new ArrayBuffer(10))).rejects.toMatchObject({
      code: "unreadable",
    });
  });

  it("reads a chosen folder without its own name and checks its limits before reading", async () => {
    const file = (webkitRelativePath: string, bytes: Uint8Array) => ({
      webkitRelativePath,
      name: webkitRelativePath.split("/").at(-1)!,
      size: bytes.byteLength,
      arrayBuffer: async () => bytes.buffer as ArrayBuffer,
    });
    const set = await readLinkIconSet(
      readLinkIconFolder([file("icons/github.com.png", png(1)), file("icons/x.png", png(2))]),
    );
    expect(outcome(set.rules)).toEqual([
      ["github.com", "github.com", null],
      ["x", "x", null],
    ]);
    expect(() =>
      readLinkIconFolder([{ ...file("icons/a.png", png(1)), size: 65 * 1024 * 1024 }]),
    ).toThrow(expect.objectContaining({ code: "too-large" }));
  });
});

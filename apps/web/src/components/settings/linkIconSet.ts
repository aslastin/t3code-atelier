import { boundedZip } from "@t3tools/client-runtime/zip/bounded-zip";
import { checkZipDirectory } from "@t3tools/client-runtime/zip/directory";
import { isZipError } from "@t3tools/client-runtime/zip/error";
import { LINK_ICON_MAX_BYTES, LINK_ICON_MAX_PATTERNS, LinkIconPattern } from "@t3tools/contracts";
import { linkIconExtension, parseLinkIconPattern } from "@t3tools/shared/linkIcons";
import JSZip from "jszip";
import * as Schema from "effect/Schema";

// Atelier fork: a set of link icons as a .zip or a folder, with an optional manifest.json.

export const LINK_ICON_SET_MAX_ENTRIES = 1000;
const LINK_ICON_SET_MAX_BYTES = 64 * 1024 * 1024;
const MANIFEST_MAX_BYTES = 1024 * 1024;
const MANIFEST = "manifest.json";
const IMAGE_NAME = /\.(?:png|svg|ico|webp|gif)$/iu;
const isLinkIconPattern = Schema.is(LinkIconPattern);

const LINK_ICON_SET_ERROR_CODES = [
  "too-many-entries",
  "too-large",
  "unreadable",
  "encrypted",
  "manifest-invalid",
  "manifest-outside",
  "same-path",
] as const;
export type LinkIconSetErrorCode = (typeof LINK_ICON_SET_ERROR_CODES)[number];

/** A set that cannot be read at all, as opposed to a rule that is skipped. */
export class LinkIconSetError extends Schema.TaggedError<LinkIconSetError>()("LinkIconSetError", {
  code: Schema.Literals(LINK_ICON_SET_ERROR_CODES),
}) {}

export const isLinkIconSetError = Schema.is(LinkIconSetError);

/** A file of the set, read only when a rule needs its bytes. */
export interface LinkIconSetEntry {
  readonly size: number;
  readonly symlink: boolean;
  readonly read: () => Promise<Uint8Array>;
}

export type LinkIconSetSkip =
  | "image-too-large"
  | "image-type"
  | "invalid-pattern"
  | "too-many-patterns"
  | "file-missing"
  | "file-outside"
  | "duplicate";

export interface LinkIconSetPattern {
  /** The entry of `match` as the set wrote it. */
  readonly match: string;
  /** The canonical pattern, or null when `match` is not a site or a page. */
  readonly pattern: string | null;
  /** Why this site or page is left out while the icon may still be imported. */
  readonly skip: "invalid-pattern" | "duplicate" | null;
}

export interface LinkIconSetIcon {
  readonly patterns: ReadonlyArray<LinkIconSetPattern>;
  /** The file as the set named it. */
  readonly file: string;
  readonly bytes: Uint8Array | null;
  readonly skip: LinkIconSetSkip | null;
}

/** A path inside the set, or null for an absolute path or one with `..`. */
function insidePath(name: string): string | null {
  // macOS writes decomposed names; a manifest typed by hand has composed ones.
  const unified = name.normalize("NFC").replaceAll("\\", "/");
  if (unified.startsWith("/") || /^[a-z]:/iu.test(unified)) return null;
  const parts = unified.split("/").filter((part) => part !== "" && part !== ".");
  if (parts.includes("..")) return null;
  return parts.join("/");
}

/** Archiver litter: macOS resource forks and hidden files such as `.DS_Store`. */
function isLitter(path: string): boolean {
  return path.split("/")[0] === "__MACOSX" || (path.split("/").at(-1) ?? "").startsWith(".");
}

/**
 * Keeps the entries a set may use, keyed by their path from the set's root: the folder that holds
 * the shallowest manifest.json, or else a single folder that holds everything, as a chosen folder
 * does. Nothing outside the root is kept, so no rule can reach it.
 */
function setEntries(
  named: ReadonlyArray<readonly [string, LinkIconSetEntry]>,
): Map<string, LinkIconSetEntry> {
  const kept: Array<readonly [string, LinkIconSetEntry]> = [];
  for (const [name, entry] of named) {
    const path = insidePath(name);
    if (path === null || path === "" || isLitter(path)) continue;
    kept.push([path, entry]);
  }
  const depth = (path: string) => path.split("/").length;
  const manifest = kept
    .map(([path]) => path)
    .filter((path) => path === MANIFEST || path.endsWith(`/${MANIFEST}`))
    .toSorted((left, right) => depth(left) - depth(right) || left.localeCompare(right))[0];
  let root = manifest === undefined ? "" : manifest.slice(0, -MANIFEST.length);
  if (manifest === undefined) {
    const top = kept[0]?.[0].split("/")[0];
    if (top !== undefined && kept.every(([path]) => path.startsWith(`${top}/`))) root = `${top}/`;
  }
  const entries = new Map<string, LinkIconSetEntry>();
  for (const [path, entry] of kept) {
    if (!path.startsWith(root)) continue;
    const key = path.slice(root.length);
    if (entries.has(key)) throw new LinkIconSetError({ code: "same-path" });
    entries.set(key, entry);
  }
  return entries;
}

export async function readLinkIconZip(bytes: ArrayBuffer): Promise<Map<string, LinkIconSetEntry>> {
  let files: Awaited<ReturnType<typeof boundedZip>>;
  let records: number;
  try {
    files = await boundedZip(bytes, LINK_ICON_SET_MAX_BYTES, {
      maxFileBytes: LINK_ICON_SET_MAX_BYTES,
      totalLimit: LINK_ICON_SET_MAX_BYTES,
      maxEntries: LINK_ICON_SET_MAX_ENTRIES,
    });
    ({ records } = checkZipDirectory(bytes, LINK_ICON_SET_MAX_ENTRIES));
  } catch (cause) {
    if (!isZipError(cause)) throw new LinkIconSetError({ code: "unreadable" });
    switch (cause.code) {
      case "archive-too-many-entries":
        throw new LinkIconSetError({ code: "too-many-entries" });
      case "file-too-large":
      case "archive-expanded-too-large":
        throw new LinkIconSetError({ code: "too-large" });
      case "password-required":
      case "password-incorrect":
      case "encryption-unsupported":
        throw new LinkIconSetError({ code: "encrypted" });
      default:
        throw new LinkIconSetError({ code: "unreadable" });
    }
  }
  // JSZip keeps one entry per resolved name, so `../x.png` can silently replace `x.png`, and
  // which entry keeps its original name is up to the archive. Any merge makes the set unknown.
  if (files.size !== records) throw new LinkIconSetError({ code: "same-path" });
  for (const [name, file] of files) {
    if (insidePath(file.originalName) === null && name.split("/").at(-1) === MANIFEST) {
      throw new LinkIconSetError({ code: "manifest-outside" });
    }
  }
  return setEntries(
    Array.from(files)
      .filter(([, file]) => !file.directory)
      // A name with `..` arrives resolved, possibly over a real entry; the original reveals it.
      .map(([, file]) => [
        file.originalName,
        { size: file.bytes.byteLength, symlink: file.symlink, read: async () => file.bytes },
      ]),
  );
}

/** Files from a folder picker; the browser gives only files inside the chosen folder. */
export function readLinkIconFolder(
  files: ReadonlyArray<{
    readonly webkitRelativePath: string;
    readonly name: string;
    readonly size: number;
    readonly arrayBuffer: () => Promise<ArrayBuffer>;
  }>,
): Map<string, LinkIconSetEntry> {
  if (files.length > LINK_ICON_SET_MAX_ENTRIES)
    throw new LinkIconSetError({ code: "too-many-entries" });
  if (files.reduce((total, file) => total + file.size, 0) > LINK_ICON_SET_MAX_BYTES) {
    throw new LinkIconSetError({ code: "too-large" });
  }
  return setEntries(
    files.map((file) => [
      file.webkitRelativePath || file.name,
      {
        size: file.size,
        symlink: false,
        read: async () => new Uint8Array(await file.arrayBuffer()),
      },
    ]),
  );
}

async function imageIcon(
  patterns: ReadonlyArray<LinkIconSetPattern>,
  file: string,
  entry: LinkIconSetEntry,
): Promise<LinkIconSetIcon> {
  const icon = { patterns, file };
  if (entry.size > LINK_ICON_MAX_BYTES) return { ...icon, bytes: null, skip: "image-too-large" };
  const bytes = await entry.read();
  if (bytes.byteLength > LINK_ICON_MAX_BYTES) {
    return { ...icon, bytes: null, skip: "image-too-large" };
  }
  if (linkIconExtension(bytes) === null) return { ...icon, bytes: null, skip: "image-type" };
  return { ...icon, bytes, skip: null };
}

function canonical(match: string): string | null {
  const parsed = parseLinkIconPattern(match)?.canonical ?? null;
  return parsed !== null && isLinkIconPattern(parsed) ? parsed : null;
}

function setPattern(match: string, pattern = canonical(match)): LinkIconSetPattern {
  return { match, pattern, skip: pattern === null ? "invalid-pattern" : null };
}

/** `match` as a string or a list of strings; anything else is a site that is not one. */
function manifestPatterns(match: unknown): ReadonlyArray<LinkIconSetPattern> {
  const entries = Array.isArray(match) ? match : [match];
  return entries.map((entry) => setPattern(typeof entry === "string" ? entry : ""));
}

async function manifestRules(entry: LinkIconSetEntry): Promise<ReadonlyArray<unknown>> {
  if (entry.size > MANIFEST_MAX_BYTES) throw new LinkIconSetError({ code: "manifest-invalid" });
  let manifest: unknown;
  try {
    manifest = JSON.parse(new TextDecoder().decode(await entry.read()));
  } catch {
    throw new LinkIconSetError({ code: "manifest-invalid" });
  }
  if (
    typeof manifest !== "object" ||
    manifest === null ||
    !("version" in manifest) ||
    manifest.version !== 1 ||
    !("rules" in manifest) ||
    !Array.isArray(manifest.rules) ||
    manifest.rules.length > LINK_ICON_SET_MAX_ENTRIES
  ) {
    throw new LinkIconSetError({ code: "manifest-invalid" });
  }
  return manifest.rules;
}

/**
 * A site or page an earlier icon of the set has is left out of a later one. An icon is skipped
 * when none of its sites is left, or when it lists more than an icon may hold.
 */
function dropDuplicates(icons: ReadonlyArray<LinkIconSetIcon>): ReadonlyArray<LinkIconSetIcon> {
  const seen = new Set<string>();
  return icons.map((icon) => {
    if (icon.patterns.length > LINK_ICON_MAX_PATTERNS) {
      return { ...icon, bytes: null, skip: icon.skip ?? "too-many-patterns" };
    }
    const patterns = icon.patterns.map((entry) => {
      if (entry.skip !== null || entry.pattern === null) return entry;
      if (seen.has(entry.pattern)) return { ...entry, skip: "duplicate" as const };
      if (icon.skip === null) seen.add(entry.pattern);
      return entry;
    });
    if (icon.skip !== null) return { ...icon, patterns };
    if (patterns.some((entry) => entry.skip === null)) return { ...icon, patterns };
    const skip = patterns.some((entry) => entry.skip === "duplicate")
      ? "duplicate"
      : "invalid-pattern";
    return { ...icon, patterns, bytes: null, skip };
  });
}

/**
 * The icons of a set, with the bytes of each one that passes the checks a manual upload gets,
 * except decoding, which needs a browser. An icon's file is only ever looked up among `entries`.
 */
export async function readLinkIconSet(
  entries: ReadonlyMap<string, LinkIconSetEntry>,
): Promise<{ readonly manifest: boolean; readonly icons: ReadonlyArray<LinkIconSetIcon> }> {
  const manifest = entries.get(MANIFEST);
  if (manifest?.symlink === true) throw new LinkIconSetError({ code: "manifest-outside" });
  const icons: LinkIconSetIcon[] = [];
  if (manifest !== undefined) {
    for (const item of await manifestRules(manifest)) {
      const record = typeof item === "object" && item !== null ? item : {};
      const patterns = manifestPatterns("match" in record ? record.match : undefined);
      const file = "file" in record && typeof record.file === "string" ? record.file : "";
      const path = file === "" ? "" : insidePath(file);
      const entry = path === null || path === "" ? undefined : entries.get(path);
      const icon = { patterns, file, bytes: null };
      if (path === null || entry?.symlink === true) {
        icons.push({ ...icon, skip: "file-outside" });
      } else if (entry === undefined || path === MANIFEST) {
        icons.push({ ...icon, skip: "file-missing" });
      } else {
        icons.push(await imageIcon(patterns, file, entry));
      }
    }
  } else {
    const images = Array.from(entries)
      .filter(([path]) => IMAGE_NAME.test(path))
      .toSorted(([left], [right]) => left.localeCompare(right));
    for (const [path, entry] of images) {
      const match = (path.split("/").at(-1) ?? path).replace(IMAGE_NAME, "");
      const pattern = canonical(match);
      // A host in a file name: wildcards and paths need a manifest.
      const host = pattern !== null && !pattern.includes("/") && !pattern.startsWith("*.");
      const patterns = [setPattern(match, host ? pattern : null)];
      icons.push(
        entry.symlink
          ? { patterns, file: path, bytes: null, skip: "file-outside" }
          : await imageIcon(patterns, path, entry),
      );
    }
  }
  return { manifest: manifest !== undefined, icons: dropDuplicates(icons) };
}

/** A readable file name for an icon's image; names stay unique ignoring case. */
function exportFileName(pattern: string, extension: string, used: Set<string>): string {
  const base =
    pattern
      .replace(/^\*\./u, "_.")
      .replaceAll("/", "_")
      .replace(/[^A-Za-z0-9._-]/gu, "_") || "icon";
  for (let index = 1; ; index += 1) {
    const name = index === 1 ? `${base}.${extension}` : `${base}-${index}.${extension}`;
    if (!used.has(name.toLowerCase())) {
      used.add(name.toLowerCase());
      return name;
    }
  }
}

/** `link-icons.zip`: one image per icon and a manifest.json that lists each icon's sites. */
export async function writeLinkIconSet(
  icons: ReadonlyArray<{ readonly patterns: ReadonlyArray<string>; readonly bytes: Uint8Array }>,
): Promise<Uint8Array> {
  const zip = new JSZip();
  const used = new Set([MANIFEST]);
  const manifest = {
    version: 1,
    rules: icons.map((icon) => {
      const name = icon.patterns[0] ?? "icon";
      const file = exportFileName(name, linkIconExtension(icon.bytes) ?? "png", used);
      zip.file(file, icon.bytes);
      return { match: icon.patterns, file };
    }),
  };
  zip.file(MANIFEST, `${JSON.stringify(manifest, null, 2)}\n`);
  return zip.generateAsync({ type: "uint8array", compression: "DEFLATE" });
}

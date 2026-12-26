// Atelier fork: which of the user's link icons a link gets, and by which of its sites or pages.

import type { LinkIconExtension } from "@t3tools/contracts";

export interface LinkIconPatternParts {
  /** `*.host`: the host's subdomains, not the host itself. */
  readonly wildcard: boolean;
  /** Lowercase, punycode, without a port or a trailing dot. */
  readonly host: string;
  /** Empty for the whole site; otherwise starts with `/` and has no trailing `/`. */
  readonly path: string;
  /** The parts of `path`; `*` stands for any one part. */
  readonly segments: ReadonlyArray<string>;
  /** The form patterns are saved and compared in. */
  readonly canonical: string;
}

/** Why a pattern is not a site or a page: `*` inside a host or inside a part of the path. */
export type LinkIconPatternProblem = "invalid" | "star-in-host" | "star-in-path";

export interface LinkIconLinkParts {
  readonly host: string;
  readonly path: string;
}

const SCHEME_PATTERN = /^[a-z][a-z0-9+.-]*:\/\//i;

function trimPath(pathname: string): string {
  return pathname.replace(/\/+$/u, "");
}

function trimHost(hostname: string): string {
  return hostname.toLowerCase().replace(/\.$/u, "");
}

function pathSegments(path: string): ReadonlyArray<string> {
  return path === "" ? [] : path.slice(1).split("/");
}

/**
 * Reads a pattern: a host, `*.` and a host for its subdomains, then an optional path where `*`
 * is one whole part. A whole link keeps only its host and path; scheme, port, query and fragment
 * are dropped.
 */
export function readLinkIconPattern(
  input: string,
): { readonly parts: LinkIconPatternParts } | { readonly problem: LinkIconPatternProblem } {
  let text = input.trim();
  if (text === "") return { problem: "invalid" };
  let hostPart: string;
  let pathPart: string;
  if (SCHEME_PATTERN.test(text)) {
    let url: URL;
    try {
      url = new URL(text);
    } catch {
      return { problem: "invalid" };
    }
    if (url.username !== "" || url.password !== "") return { problem: "invalid" };
    hostPart = url.host;
    pathPart = url.pathname;
  } else {
    text = text.replace(/^\/\//u, "");
    const end = text.search(/[/?#]/u);
    hostPart = end < 0 ? text : text.slice(0, end);
    const rest = end < 0 ? "" : text.slice(end);
    pathPart = rest.startsWith("/") ? rest.replace(/[?#][\s\S]*$/u, "") : "";
  }
  const wildcard = hostPart.startsWith("*.");
  if (wildcard) hostPart = hostPart.slice(2);
  if (hostPart.includes("*")) return { problem: "star-in-host" };
  if (hostPart === "" || hostPart.includes("@")) return { problem: "invalid" };
  let url: URL;
  try {
    url = new URL(`https://${hostPart}${pathPart}`);
  } catch {
    return { problem: "invalid" };
  }
  const host = trimHost(url.hostname);
  // Chromium percent-encodes what a host may not hold (a space becomes %20); Node rejects it.
  if (host === "" || host.includes("%")) return { problem: "invalid" };
  const path = trimPath(url.pathname);
  const segments = pathSegments(path);
  if (segments.some((segment) => segment !== "*" && segment.includes("*"))) {
    return { problem: "star-in-path" };
  }
  return {
    parts: { wildcard, host, path, segments, canonical: `${wildcard ? "*." : ""}${host}${path}` },
  };
}

export function parseLinkIconPattern(input: string): LinkIconPatternParts | null {
  const read = readLinkIconPattern(input);
  return "parts" in read ? read.parts : null;
}

/** The host and path a link's icon is chosen by, or null when it has no host. */
export function linkIconLinkParts(href: string): LinkIconLinkParts | null {
  let url: URL;
  try {
    // A protocol-relative link opens as a web page, so it is read as one.
    url = new URL(href.startsWith("//") ? `https:${href}` : href);
  } catch {
    return null;
  }
  const host = trimHost(url.hostname);
  if (host === "") return null;
  return { host, path: trimPath(url.pathname) };
}

export interface CompiledLinkIconPattern<I> extends LinkIconPatternParts {
  readonly icon: I;
  readonly hostLabels: number;
}

export interface LinkIconMatch<I> {
  readonly icon: I;
  /** The canonical site or page that matched. */
  readonly pattern: string;
}

/** Parses each pattern once; a pattern that does not parse never matches. */
export function compileLinkIcons<I extends { readonly patterns: ReadonlyArray<string> }>(
  icons: ReadonlyArray<I>,
): ReadonlyArray<CompiledLinkIconPattern<I>> {
  return icons.flatMap((icon) =>
    icon.patterns.flatMap((pattern) => {
      const parts = parseLinkIconPattern(pattern);
      return parts === null ? [] : [{ ...parts, icon, hostLabels: parts.host.split(".").length }];
    }),
  );
}

function covers(
  rule: LinkIconPatternParts,
  host: string,
  segments: ReadonlyArray<string>,
): boolean {
  const hostMatches = rule.wildcard ? host.endsWith(`.${rule.host}`) : host === rule.host;
  if (!hostMatches || segments.length < rule.segments.length) return false;
  return rule.segments.every((segment, index) =>
    segment === "*" ? segments[index] !== "" : segment === segments[index],
  );
}

/**
 * Negative when `a` is more specific: an exact host before `*.`, a longer `*.` host before a
 * shorter one, more path parts before fewer, then left to right a literal part before `*`.
 */
function compareLinkIconPatterns(
  a: CompiledLinkIconPattern<unknown>,
  b: CompiledLinkIconPattern<unknown>,
): number {
  if (a.wildcard !== b.wildcard) return a.wildcard ? 1 : -1;
  if (a.hostLabels !== b.hostLabels) return b.hostLabels - a.hostLabels;
  if (a.segments.length !== b.segments.length) return b.segments.length - a.segments.length;
  for (let index = 0; index < a.segments.length; index += 1) {
    const aStar = a.segments[index] === "*";
    if (aStar !== (b.segments[index] === "*")) return aStar ? 1 : -1;
  }
  return 0;
}

/** Every site or page that covers the link, the one that gives its icon first. */
export function matchingLinkIcons<I>(
  patterns: ReadonlyArray<CompiledLinkIconPattern<I>>,
  href: string,
): ReadonlyArray<LinkIconMatch<I>> {
  if (patterns.length === 0) return [];
  const link = linkIconLinkParts(href);
  if (link === null) return [];
  const segments = pathSegments(link.path);
  return patterns
    .filter((pattern) => covers(pattern, link.host, segments))
    .sort(compareLinkIconPatterns)
    .map((pattern) => ({ icon: pattern.icon, pattern: pattern.canonical }));
}

/** The most specific site or page that covers the link; the order of the icons does not matter. */
export function matchLinkIcon<I>(
  patterns: ReadonlyArray<CompiledLinkIconPattern<I>>,
  href: string,
): LinkIconMatch<I> | null {
  if (patterns.length === 0) return null;
  const link = linkIconLinkParts(href);
  if (link === null) return null;
  const segments = pathSegments(link.path);
  let best: CompiledLinkIconPattern<I> | null = null;
  for (const pattern of patterns) {
    if (
      covers(pattern, link.host, segments) &&
      (best === null || compareLinkIconPatterns(pattern, best) < 0)
    ) {
      best = pattern;
    }
  }
  return best === null ? null : { icon: best.icon, pattern: best.canonical };
}

// Processing instructions (`<?xml …?>`, `<?xml-stylesheet …?>`), comments and a doctype may precede the root.
const SVG_START = /^\s*(?:(?:<\?[\s\S]*?\?>|<!--[\s\S]*?-->|<!DOCTYPE[^>]*>)\s*)*<svg[\s>]/iu;

/** The type the bytes are, read from the bytes so a misnamed file cannot change how it is served. */
export function linkIconExtension(bytes: Uint8Array): LinkIconExtension | null {
  const startsWith = (prefix: ReadonlyArray<number>, offset = 0) =>
    prefix.every((byte, index) => bytes[offset + index] === byte);
  const ascii = (text: string) => Array.from(text, (character) => character.charCodeAt(0));
  if (startsWith([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "png";
  if (startsWith(ascii("GIF87a")) || startsWith(ascii("GIF89a"))) return "gif";
  if (startsWith(ascii("RIFF")) && startsWith(ascii("WEBP"), 8)) return "webp";
  if (startsWith([0x00, 0x00, 0x01, 0x00]) && bytes.length > 6) return "ico";
  // TextDecoder drops a leading byte order mark. The whole file: a long prelude may precede the root.
  const text = new TextDecoder().decode(bytes);
  return SVG_START.test(text) ? "svg" : null;
}

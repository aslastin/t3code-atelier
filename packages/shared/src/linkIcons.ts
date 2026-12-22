// Atelier fork: which of the user's link icon rules gives a link its icon.

import type { LinkIconExtension } from "@t3tools/contracts";

export interface LinkIconPatternParts {
  /** `*.host`: the host's subdomains, not the host itself. */
  readonly wildcard: boolean;
  /** Lowercase, punycode, without a port or a trailing dot. */
  readonly host: string;
  /** Empty for the whole site; otherwise starts with `/` and has no trailing `/`. */
  readonly path: string;
  /** The form rules are saved and compared in. */
  readonly canonical: string;
}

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

/**
 * Reads a rule's pattern: a host, `*.` and a host for its subdomains, then an optional path.
 * A whole link keeps only its host and path; scheme, port, query and fragment are dropped.
 */
export function parseLinkIconPattern(input: string): LinkIconPatternParts | null {
  let text = input.trim();
  if (text === "") return null;
  let hostPart: string;
  let pathPart: string;
  if (SCHEME_PATTERN.test(text)) {
    let url: URL;
    try {
      url = new URL(text);
    } catch {
      return null;
    }
    if (url.username !== "" || url.password !== "") return null;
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
  if (hostPart === "" || hostPart.includes("*") || hostPart.includes("@")) return null;
  let url: URL;
  try {
    url = new URL(`https://${hostPart}${pathPart}`);
  } catch {
    return null;
  }
  const host = trimHost(url.hostname);
  // Chromium percent-encodes what a host may not hold (a space becomes %20); Node rejects it.
  if (host === "" || host.includes("%")) return null;
  const path = trimPath(url.pathname);
  return { wildcard, host, path, canonical: `${wildcard ? "*." : ""}${host}${path}` };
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

export interface CompiledLinkIconRule<R> extends LinkIconPatternParts {
  readonly rule: R;
  readonly hostLabels: number;
  readonly pathSegments: number;
}

/** Parses each rule once; a rule whose pattern does not parse never matches. */
export function compileLinkIconRules<R extends { readonly pattern: string }>(
  rules: ReadonlyArray<R>,
): ReadonlyArray<CompiledLinkIconRule<R>> {
  return rules.flatMap((rule) => {
    const parts = parseLinkIconPattern(rule.pattern);
    return parts === null
      ? []
      : [
          {
            ...parts,
            rule,
            hostLabels: parts.host.split(".").length,
            pathSegments: parts.path === "" ? 0 : parts.path.split("/").length - 1,
          },
        ];
  });
}

function covers(rule: LinkIconPatternParts, link: LinkIconLinkParts): boolean {
  const hostMatches = rule.wildcard ? link.host.endsWith(`.${rule.host}`) : link.host === rule.host;
  if (!hostMatches) return false;
  return rule.path === "" || link.path === rule.path || link.path.startsWith(`${rule.path}/`);
}

/** Exact hosts before `*.`, a longer `*.` host before a shorter one, then the longer path. */
function moreSpecific<R>(a: CompiledLinkIconRule<R>, b: CompiledLinkIconRule<R>): boolean {
  if (a.wildcard !== b.wildcard) return !a.wildcard;
  if (a.hostLabels !== b.hostLabels) return a.hostLabels > b.hostLabels;
  return a.pathSegments > b.pathSegments;
}

/** The most specific rule that covers the link; the order of the rules does not matter. */
export function matchLinkIconRule<R>(
  rules: ReadonlyArray<CompiledLinkIconRule<R>>,
  href: string,
): R | null {
  if (rules.length === 0) return null;
  const link = linkIconLinkParts(href);
  if (link === null) return null;
  let best: CompiledLinkIconRule<R> | null = null;
  for (const rule of rules) {
    if (covers(rule, link) && (best === null || moreSpecific(rule, best))) best = rule;
  }
  return best?.rule ?? null;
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

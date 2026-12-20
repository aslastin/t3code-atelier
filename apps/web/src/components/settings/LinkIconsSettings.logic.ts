import { LINK_ICON_MAX_BYTES, type LinkIconRule } from "@t3tools/contracts";
import {
  type CompiledLinkIconRule,
  linkIconLinkParts,
  matchLinkIconRule,
} from "@t3tools/shared/linkIcons";

// Atelier fork: what the Link icons settings show and accept.

const SCHEME_PATTERN = /^[a-z][a-z0-9+.-]*:\/\//iu;

export type LinkIconProbeResult =
  | { readonly kind: "empty" }
  | { readonly kind: "invalid" }
  | { readonly kind: "none" }
  | { readonly kind: "match"; readonly rule: LinkIconRule };

/** Which rule gives a pasted link its icon. A link without a scheme is read as https. */
export function probeLinkIcon(
  input: string,
  rules: ReadonlyArray<CompiledLinkIconRule<LinkIconRule>>,
): LinkIconProbeResult {
  const text = input.trim();
  if (text === "") return { kind: "empty" };
  const href = SCHEME_PATTERN.test(text) ? text : `https://${text}`;
  if (/\s/u.test(text) || linkIconLinkParts(href) === null) return { kind: "invalid" };
  const rule = matchLinkIconRule(rules, href);
  return rule === null ? { kind: "none" } : { kind: "match", rule };
}

const ACCEPTED_TYPES = new Set([
  "image/png",
  "image/svg+xml",
  "image/x-icon",
  "image/vnd.microsoft.icon",
  "image/webp",
  "image/gif",
]);
const ACCEPTED_EXTENSIONS = /\.(?:png|svg|ico|webp|gif)$/iu;

export const LINK_ICON_FILE_ACCEPT =
  ".png,.svg,.ico,.webp,.gif,image/png,image/svg+xml,image/x-icon,image/vnd.microsoft.icon,image/webp,image/gif";

/** Why a chosen file cannot be an icon; the server checks the bytes again. */
export function linkIconFileProblem(file: {
  readonly name: string;
  readonly type: string;
  readonly size: number;
}): "type" | "size" | null {
  if (!ACCEPTED_TYPES.has(file.type) && !ACCEPTED_EXTENSIONS.test(file.name)) return "type";
  if (file.size === 0) return "type";
  return file.size > LINK_ICON_MAX_BYTES ? "size" : null;
}

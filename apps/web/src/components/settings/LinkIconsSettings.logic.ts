import {
  LINK_ICON_IMPORT_MAX_RULES,
  LINK_ICON_MAX_BYTES,
  type LinkIconRule,
} from "@t3tools/contracts";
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

/** Whether the browser can show the image; a damaged file must not replace a working icon. */
export function imageDecodes(url: string): Promise<boolean> {
  const probe = new Image();
  probe.src = url;
  return probe.decode().then(
    () => true,
    () => false,
  );
}

/** Base64 characters one import call may carry, so no single message grows large. */
const IMPORT_BATCH_CHARS = 4 * 1024 * 1024;

/** Splits a set into import calls by rule count and by payload size. */
export function linkIconImportBatches<R extends { readonly image: { readonly data: string } }>(
  rules: ReadonlyArray<R>,
  maxRules = LINK_ICON_IMPORT_MAX_RULES,
  maxChars = IMPORT_BATCH_CHARS,
): ReadonlyArray<ReadonlyArray<R>> {
  const batches: R[][] = [];
  let batch: R[] = [];
  let chars = 0;
  for (const rule of rules) {
    if (
      batch.length > 0 &&
      (batch.length >= maxRules || chars + rule.image.data.length > maxChars)
    ) {
      batches.push(batch);
      batch = [];
      chars = 0;
    }
    batch.push(rule);
    chars += rule.image.data.length;
  }
  if (batch.length > 0) batches.push(batch);
  return batches;
}

export type LinkIconImportStatus = "new" | "replaces" | "keeps" | "skipped";

/** What importing a rule does to rules that have its pattern. */
export function linkIconImportStatus(
  rule: { readonly pattern: string | null; readonly skip: unknown },
  existing: ReadonlySet<string>,
  replaceExisting: boolean,
): LinkIconImportStatus {
  if (rule.skip !== null || rule.pattern === null) return "skipped";
  if (!existing.has(rule.pattern)) return "new";
  return replaceExisting ? "replaces" : "keeps";
}

/**
 * Rules an import sends. Statuses compare with one environment; with several, a rule that one
 * keeps may be new in another, so every rule that passed the checks goes and each server decides.
 */
export function linkIconImportCount(
  statuses: ReadonlyArray<LinkIconImportStatus>,
  severalEnvironments: boolean,
): number {
  return statuses.filter(
    (status) =>
      status === "new" || status === "replaces" || (severalEnvironments && status === "keeps"),
  ).length;
}

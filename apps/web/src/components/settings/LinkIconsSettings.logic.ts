import {
  LINK_ICON_IMPORT_MAX_ICONS,
  LINK_ICON_MAX_BYTES,
  type LinkIcon,
  LinkIconPattern,
} from "@t3tools/contracts";
import {
  type CompiledLinkIconPattern,
  linkIconLinkParts,
  type LinkIconMatch,
  type LinkIconPatternProblem,
  matchingLinkIcons,
  parseLinkIconPattern,
  readLinkIconPattern,
} from "@t3tools/shared/linkIcons";
import * as Schema from "effect/Schema";

// Atelier fork: what the Link icons settings show and accept.

const SCHEME_PATTERN = /^[a-z][a-z0-9+.-]*:\/\//iu;
const isLinkIconPattern = Schema.is(LinkIconPattern);

export type LinkIconProbeResult =
  | { readonly kind: "empty" }
  | { readonly kind: "invalid" }
  | { readonly kind: "none" }
  | {
      readonly kind: "match";
      readonly icon: LinkIcon;
      readonly pattern: string;
      /** Sites and pages that also cover the link, more specific first. */
      readonly others: ReadonlyArray<LinkIconMatch<LinkIcon>>;
    };

/** Which icon a pasted link gets, and by which site. A link without a scheme is read as https. */
export function probeLinkIcon(
  input: string,
  patterns: ReadonlyArray<CompiledLinkIconPattern<LinkIcon>>,
): LinkIconProbeResult {
  const text = input.trim();
  if (text === "") return { kind: "empty" };
  const href = SCHEME_PATTERN.test(text) ? text : `https://${text}`;
  if (/\s/u.test(text) || linkIconLinkParts(href) === null) return { kind: "invalid" };
  const [best, ...others] = matchingLinkIcons(patterns, href);
  return best === undefined
    ? { kind: "none" }
    : { kind: "match", icon: best.icon, pattern: best.pattern, others };
}

/** The canonical form of each site, keyed to the icon that holds it. */
export function linkIconOwners(icons: ReadonlyArray<LinkIcon>): ReadonlyMap<string, LinkIcon> {
  const owners = new Map<string, LinkIcon>();
  for (const icon of icons) {
    for (const pattern of icon.patterns) {
      owners.set(parseLinkIconPattern(pattern)?.canonical ?? pattern, icon);
    }
  }
  return owners;
}

export type LinkIconSiteCheck =
  | { readonly kind: "empty" }
  | { readonly kind: "ok"; readonly pattern: string }
  | { readonly kind: "problem"; readonly problem: LinkIconPatternProblem }
  | { readonly kind: "repeated" }
  | { readonly kind: "taken"; readonly icon: LinkIcon };

/**
 * Checks each site typed in the icon dialog on its own: a blank line is ignored, a site listed
 * twice is flagged on its later line, and a site another icon holds is refused.
 */
export function checkLinkIconSites(
  inputs: ReadonlyArray<string>,
  icons: ReadonlyArray<LinkIcon>,
  editing: LinkIcon | null,
): ReadonlyArray<LinkIconSiteCheck> {
  const owners = linkIconOwners(icons);
  const seen = new Set<string>();
  return inputs.map((input): LinkIconSiteCheck => {
    if (input.trim() === "") return { kind: "empty" };
    const read = readLinkIconPattern(input);
    if ("problem" in read) return { kind: "problem", problem: read.problem };
    const pattern = read.parts.canonical;
    if (!isLinkIconPattern(pattern)) return { kind: "problem", problem: "invalid" };
    if (seen.has(pattern)) return { kind: "repeated" };
    seen.add(pattern);
    const owner = owners.get(pattern);
    if (owner !== undefined && owner.file !== editing?.file) return { kind: "taken", icon: owner };
    return { kind: "ok", pattern };
  });
}

/**
 * Sites pasted at once: one per line, or separated by spaces or commas. A whole link stays whole,
 * since its query may hold commas.
 */
export function splitPastedSites(text: string): ReadonlyArray<string> {
  return text.split(/\s+/u).flatMap((piece) => {
    const part = piece.replace(/,+$/u, "");
    if (part === "") return [];
    return SCHEME_PATTERN.test(part) ? [part] : part.split(",").filter((site) => site !== "");
  });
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

/** Splits a set into import calls by icon count and by payload size. */
export function linkIconImportBatches<R extends { readonly image: { readonly data: string } }>(
  icons: ReadonlyArray<R>,
  maxIcons = LINK_ICON_IMPORT_MAX_ICONS,
  maxChars = IMPORT_BATCH_CHARS,
): ReadonlyArray<ReadonlyArray<R>> {
  const batches: R[][] = [];
  let batch: R[] = [];
  let chars = 0;
  for (const icon of icons) {
    if (
      batch.length > 0 &&
      (batch.length >= maxIcons || chars + icon.image.data.length > maxChars)
    ) {
      batches.push(batch);
      batch = [];
      chars = 0;
    }
    batch.push(icon);
    chars += icon.image.data.length;
  }
  if (batch.length > 0) batches.push(batch);
  return batches;
}

export type LinkIconImportStatus = "new" | "replaces" | "keeps" | "skipped";
export type LinkIconImportSiteStatus = "new" | "moves" | "stays" | "skipped";

export interface LinkIconImportPlan {
  readonly status: LinkIconImportStatus;
  /** One per site of the set's icon, in its order. */
  readonly sites: ReadonlyArray<{
    readonly status: LinkIconImportSiteStatus;
    /** The icon that holds the site now. */
    readonly owner: LinkIcon | null;
  }>;
}

/**
 * What importing each icon of a set does to the icons that exist: a site another icon holds
 * stays there, or with `replaceExisting` moves to the imported icon. `emptied` are the icons
 * that lose every site, which the server deletes.
 */
export function linkIconImportPlans(
  items: ReadonlyArray<{
    readonly patterns: ReadonlyArray<{ readonly pattern: string | null; readonly skip: unknown }>;
    readonly skip: unknown;
  }>,
  existing: ReadonlyArray<LinkIcon>,
  replaceExisting: boolean,
): { readonly plans: ReadonlyArray<LinkIconImportPlan>; readonly emptied: ReadonlySet<LinkIcon> } {
  const owners = linkIconOwners(existing);
  const movedCount = new Map<LinkIcon, number>();
  const plans = items.map((item): LinkIconImportPlan => {
    const skipped = item.skip !== null;
    const sites = item.patterns.map((entry) => {
      const owner = entry.pattern === null ? null : (owners.get(entry.pattern) ?? null);
      const status: LinkIconImportSiteStatus =
        skipped || entry.skip !== null || entry.pattern === null
          ? "skipped"
          : owner === null
            ? "new"
            : replaceExisting
              ? "moves"
              : "stays";
      if (status === "moves" && owner !== null) {
        movedCount.set(owner, (movedCount.get(owner) ?? 0) + 1);
      }
      return { status, owner };
    });
    const status: LinkIconImportStatus = skipped
      ? "skipped"
      : sites.some((site) => site.status === "moves")
        ? "replaces"
        : sites.some((site) => site.status === "new")
          ? "new"
          : "keeps";
    return { status, sites };
  });
  const emptied = new Set(
    Array.from(movedCount)
      .filter(([icon, count]) => count >= icon.patterns.length)
      .map(([icon]) => icon),
  );
  return { plans, emptied };
}

/**
 * Icons an import sends. Statuses compare with one environment; with several, an icon that one
 * keeps may be new in another, so every icon that passed the checks goes and each server decides.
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

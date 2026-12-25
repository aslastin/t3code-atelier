import * as Schema from "effect/Schema";
import * as SchemaTransformation from "effect/SchemaTransformation";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";

// Atelier fork: the user's own icons for links to sites or parts of them.

export const LINK_ICON_MAX_BYTES = 256 * 1024;

/** The image types a link icon may be, by the extension its file gets on the server. */
export const LINK_ICON_EXTENSION_MIME_TYPES = {
  png: "image/png",
  svg: "image/svg+xml",
  ico: "image/x-icon",
  webp: "image/webp",
  gif: "image/gif",
} as const;
export type LinkIconExtension = keyof typeof LINK_ICON_EXTENSION_MIME_TYPES;

/** A host, `*.` and a host for its subdomains, then an optional path; the server normalizes it. */
export const LinkIconPattern = TrimmedNonEmptyString.check(
  Schema.isMaxLength(512),
  Schema.isPattern(/^[^\s\p{Cc}]+$/u),
);
export type LinkIconPattern = typeof LinkIconPattern.Type;

/** A file the server named in its link icons directory; never a path. */
export const LinkIconFile = Schema.String.check(
  Schema.isPattern(/^[0-9a-f]{32}\.(?:png|svg|ico|webp|gif)$/),
);
export type LinkIconFile = typeof LinkIconFile.Type;

/** Sites and pages one icon may cover. */
export const LINK_ICON_MAX_PATTERNS = 100;

const LinkIconPatterns = Schema.Array(LinkIconPattern).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(LINK_ICON_MAX_PATTERNS),
);

/** One image for a list of sites and pages; a site or page belongs to one icon only. */
export const LinkIcon = Schema.Struct({
  patterns: LinkIconPatterns,
  file: LinkIconFile,
});
export type LinkIcon = typeof LinkIcon.Type;

/** A rule saved before an icon could cover several sites: read as an icon with one. */
const LegacyLinkIconRule = Schema.Struct({ pattern: LinkIconPattern, file: LinkIconFile }).pipe(
  Schema.decodeTo(
    Schema.toType(LinkIcon),
    SchemaTransformation.transform({
      decode: (rule): LinkIcon => ({ patterns: [rule.pattern], file: rule.file }),
      encode: (icon) => ({ pattern: icon.patterns[0]!, file: icon.file }),
    }),
  ),
);

/** How settings hold an icon; the struct comes first so writes use it. */
export const LinkIconSetting = Schema.Union([LinkIcon, LegacyLinkIconRule]);

const base64Chars = Math.ceil(LINK_ICON_MAX_BYTES / 3) * 4;

export const LinkIconImageUpload = Schema.Struct({
  /** Base64 of the image bytes; the server reads the type from the bytes. */
  data: Schema.String.check(Schema.isMaxLength(base64Chars), Schema.isPattern(/^[A-Za-z0-9+/=]+$/)),
});
export type LinkIconImageUpload = typeof LinkIconImageUpload.Type;

export const LinkIconSaveInput = Schema.Struct({
  patterns: LinkIconPatterns,
  /**
   * The sites and pages of the icon being edited, as the client showed them. The icon that holds
   * the first of them that exists gets `patterns`, and keeps its image unless `image` is set.
   */
  editing: Schema.optionalKey(LinkIconPatterns),
  /** Required for a new icon. */
  image: Schema.optionalKey(LinkIconImageUpload),
});
export type LinkIconSaveInput = typeof LinkIconSaveInput.Type;

export const LinkIconRemoveInput = Schema.Struct({
  /** Removed from whichever icons hold them; an icon left with none is deleted with its file. */
  patterns: LinkIconPatterns,
});
export type LinkIconRemoveInput = typeof LinkIconRemoveInput.Type;

export const LinkIconMutationResult = Schema.Struct({
  icons: Schema.Array(LinkIcon),
});
export type LinkIconMutationResult = typeof LinkIconMutationResult.Type;

/** Icons one import call carries; a client splits a bigger set into several calls. */
export const LINK_ICON_IMPORT_MAX_ICONS = 200;

export const LinkIconImportIcon = Schema.Struct({
  patterns: LinkIconPatterns,
  image: LinkIconImageUpload,
});
export type LinkIconImportIcon = typeof LinkIconImportIcon.Type;

export const LinkIconImportInput = Schema.Struct({
  icons: Schema.Array(LinkIconImportIcon).check(Schema.isMaxLength(LINK_ICON_IMPORT_MAX_ICONS)),
  /**
   * False keeps a site or page that another icon has; true moves it to the imported icon, and an
   * icon left with none is deleted.
   */
  replaceExisting: Schema.Boolean,
});
export type LinkIconImportInput = typeof LinkIconImportInput.Type;

export const LinkIconErrorReason = Schema.Literals([
  "invalid-pattern",
  "image-required",
  "image-too-large",
  "image-type",
  "duplicate-pattern",
  "pattern-taken",
  "not-saved",
]);
export type LinkIconErrorReason = typeof LinkIconErrorReason.Type;

export const LinkIconImportOutcome = Schema.Struct({
  /** The sites and pages the imported icon got. */
  patterns: Schema.Array(Schema.String),
  outcome: Schema.Literals(["added", "replaced", "kept", "skipped"]),
  reason: Schema.optionalKey(LinkIconErrorReason),
});
export type LinkIconImportOutcome = typeof LinkIconImportOutcome.Type;

export const LinkIconImportResult = Schema.Struct({
  icons: Schema.Array(LinkIcon),
  /** One per input icon, in input order. */
  outcomes: Schema.Array(LinkIconImportOutcome),
});
export type LinkIconImportResult = typeof LinkIconImportResult.Type;

export const LinkIconExportResult = Schema.Struct({
  icons: Schema.Array(LinkIconImportIcon),
  /** Sites and pages of icons left out because their file could not be read. */
  missing: Schema.Array(LinkIconPattern),
});
export type LinkIconExportResult = typeof LinkIconExportResult.Type;

export class LinkIconError extends Schema.TaggedError<LinkIconError>()("LinkIconError", {
  reason: LinkIconErrorReason,
  pattern: Schema.String,
  /** For `pattern-taken`: the first site or page of the icon that has `pattern`. */
  takenBy: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    switch (this.reason) {
      case "invalid-pattern":
        return `"${this.pattern}" is not a site or a page.`;
      case "image-required":
        return `Choose an icon for "${this.pattern}".`;
      case "image-too-large":
        return "The icon must be 256 KB or smaller.";
      case "image-type":
        return "The icon must be a PNG, SVG, ICO, WebP or GIF image.";
      case "duplicate-pattern":
        return `"${this.pattern}" is listed more than once.`;
      case "pattern-taken":
        return `"${this.pattern}" already belongs to the icon for "${this.takenBy ?? this.pattern}".`;
      case "not-saved":
        return `The icon for "${this.pattern}" could not be saved.`;
    }
  }
}

import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";

// Atelier fork: the user's own icons for links to a site or a part of it.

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

export const LinkIconRule = Schema.Struct({
  pattern: LinkIconPattern,
  file: LinkIconFile,
});
export type LinkIconRule = typeof LinkIconRule.Type;

const base64Chars = Math.ceil(LINK_ICON_MAX_BYTES / 3) * 4;

export const LinkIconImageUpload = Schema.Struct({
  /** Base64 of the image bytes; the server reads the type from the bytes. */
  data: Schema.String.check(Schema.isMaxLength(base64Chars), Schema.isPattern(/^[A-Za-z0-9+/=]+$/)),
});
export type LinkIconImageUpload = typeof LinkIconImageUpload.Type;

export const LinkIconSaveInput = Schema.Struct({
  pattern: LinkIconPattern,
  /** The rule being edited, when its pattern changes; its icon is kept unless `image` is set. */
  replacePattern: Schema.optionalKey(LinkIconPattern),
  /** Required for a new rule. */
  image: Schema.optionalKey(LinkIconImageUpload),
});
export type LinkIconSaveInput = typeof LinkIconSaveInput.Type;

export const LinkIconRemoveInput = Schema.Struct({
  pattern: LinkIconPattern,
});
export type LinkIconRemoveInput = typeof LinkIconRemoveInput.Type;

export const LinkIconMutationResult = Schema.Struct({
  rules: Schema.Array(LinkIconRule),
});
export type LinkIconMutationResult = typeof LinkIconMutationResult.Type;

/** Rules one import call carries; a client splits a bigger set into several calls. */
export const LINK_ICON_IMPORT_MAX_RULES = 200;

export const LinkIconImportRule = Schema.Struct({
  pattern: LinkIconPattern,
  image: LinkIconImageUpload,
});
export type LinkIconImportRule = typeof LinkIconImportRule.Type;

export const LinkIconImportInput = Schema.Struct({
  rules: Schema.Array(LinkIconImportRule).check(Schema.isMaxLength(LINK_ICON_IMPORT_MAX_RULES)),
  /** False keeps a rule that already has the pattern; true replaces its icon. */
  replaceExisting: Schema.Boolean,
});
export type LinkIconImportInput = typeof LinkIconImportInput.Type;

export const LinkIconErrorReason = Schema.Literals([
  "invalid-pattern",
  "image-required",
  "image-too-large",
  "image-type",
  "duplicate-pattern",
  "not-saved",
]);
export type LinkIconErrorReason = typeof LinkIconErrorReason.Type;

export const LinkIconImportOutcome = Schema.Struct({
  pattern: Schema.String,
  outcome: Schema.Literals(["added", "replaced", "kept", "skipped"]),
  reason: Schema.optionalKey(LinkIconErrorReason),
});
export type LinkIconImportOutcome = typeof LinkIconImportOutcome.Type;

export const LinkIconImportResult = Schema.Struct({
  rules: Schema.Array(LinkIconRule),
  /** One per input rule, in input order. */
  outcomes: Schema.Array(LinkIconImportOutcome),
});
export type LinkIconImportResult = typeof LinkIconImportResult.Type;

export const LinkIconExportResult = Schema.Struct({
  rules: Schema.Array(LinkIconImportRule),
  /** Rules left out because their icon file could not be read. */
  missing: Schema.Array(LinkIconPattern),
});
export type LinkIconExportResult = typeof LinkIconExportResult.Type;

export class LinkIconError extends Schema.TaggedError<LinkIconError>()("LinkIconError", {
  reason: LinkIconErrorReason,
  pattern: Schema.String,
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
        return `"${this.pattern}" is in the set more than once.`;
      case "not-saved":
        return `The icon for "${this.pattern}" could not be saved.`;
    }
  }
}

import {
  LINK_ICON_MAX_BYTES,
  LinkIconError,
  type LinkIconExtension,
  type LinkIconMutationResult,
  type LinkIconRemoveInput,
  type LinkIconRule,
  type LinkIconSaveInput,
} from "@t3tools/contracts";
import { parseLinkIconPattern } from "@t3tools/shared/linkIcons";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Semaphore from "effect/Semaphore";

import * as ServerConfig from "../config.ts";
import * as ServerSettings from "../serverSettings.ts";
import { linkIconsDir } from "./linkIconsDir.ts";

// Atelier fork: the user's own icons for links, stored as files beside the settings.

const SVG_START =
  /^\s*(?:<\?xml[^>]*>\s*)?(?:<!--[\s\S]*?-->\s*)*(?:<!DOCTYPE[^>]*>\s*)?(?:<!--[\s\S]*?-->\s*)*<svg[\s>]/iu;

/** The type the bytes are, read from the bytes so a misnamed file cannot change how it is served. */
function linkIconExtension(bytes: Uint8Array): LinkIconExtension | null {
  const startsWith = (prefix: ReadonlyArray<number>, offset = 0) =>
    prefix.every((byte, index) => bytes[offset + index] === byte);
  const ascii = (text: string) => Array.from(text, (character) => character.charCodeAt(0));
  if (startsWith([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return "png";
  if (startsWith(ascii("GIF87a")) || startsWith(ascii("GIF89a"))) return "gif";
  if (startsWith(ascii("RIFF")) && startsWith(ascii("WEBP"), 8)) return "webp";
  if (startsWith([0x00, 0x00, 0x01, 0x00]) && bytes.length > 6) return "ico";
  // TextDecoder drops a leading byte order mark.
  const text = new TextDecoder().decode(bytes.subarray(0, 4096));
  return SVG_START.test(text) ? "svg" : null;
}

const canonicalPattern = (pattern: string) =>
  parseLinkIconPattern(pattern)?.canonical ?? pattern.trim();

/** Rules with `rule` in place of the rules it replaces, keeping the first one's place. */
function replaceLinkIconRule(
  rules: ReadonlyArray<LinkIconRule>,
  replaced: ReadonlySet<string>,
  rule: LinkIconRule,
): ReadonlyArray<LinkIconRule> {
  const next: LinkIconRule[] = [];
  let placed = false;
  for (const current of rules) {
    if (!replaced.has(canonicalPattern(current.pattern))) {
      next.push(current);
    } else if (!placed) {
      next.push(rule);
      placed = true;
    }
  }
  if (!placed) next.push(rule);
  return next;
}

export class LinkIconsService extends Context.Service<
  LinkIconsService,
  {
    /** Adds a rule, or replaces the one at `replacePattern` or at the same pattern. */
    readonly save: (
      input: LinkIconSaveInput,
    ) => Effect.Effect<LinkIconMutationResult, LinkIconError>;
    /** Removes the rule and its file. Removing a rule that is not there changes nothing. */
    readonly remove: (
      input: LinkIconRemoveInput,
    ) => Effect.Effect<LinkIconMutationResult, LinkIconError>;
  }
>()("t3/linkIcons/LinkIconsService") {}

const make = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  // Every rule write and file change runs alone, so a sweep never sees a file mid-save.
  const lock = yield* Semaphore.make(1);
  const dir = linkIconsDir(config.stateDir, path);

  const readRules = (pattern: string) =>
    settings.getSettings.pipe(
      Effect.map((current) => current.linkIcons),
      Effect.mapError((cause) => new LinkIconError({ reason: "not-saved", pattern, cause })),
    );

  const writeRules = (pattern: string, rules: ReadonlyArray<LinkIconRule>) =>
    settings.updateSettings({ linkIcons: rules }).pipe(
      Effect.map((saved) => saved.linkIcons),
      Effect.mapError((cause) => new LinkIconError({ reason: "not-saved", pattern, cause })),
    );

  /** Deletes the files no rule names: replaced icons, removed rules, and failed saves. */
  const sweep = Effect.fn("LinkIcons.sweep")(function* (rules: ReadonlyArray<LinkIconRule>) {
    const kept = new Set(rules.map((rule) => rule.file));
    const entries = yield* fs.readDirectory(dir).pipe(Effect.orElseSucceed(() => []));
    yield* Effect.forEach(
      entries.filter((entry) => !kept.has(entry)),
      (entry) => fs.remove(path.join(dir, entry), { force: true }).pipe(Effect.ignore),
      { discard: true },
    );
  });

  const writeImage = Effect.fn("LinkIcons.writeImage")(function* (pattern: string, data: string) {
    const bytes = Uint8Array.from(Buffer.from(data, "base64"));
    if (bytes.byteLength > LINK_ICON_MAX_BYTES) {
      return yield* new LinkIconError({ reason: "image-too-large", pattern });
    }
    const extension = linkIconExtension(bytes);
    if (extension === null) return yield* new LinkIconError({ reason: "image-type", pattern });
    const id = yield* random
      .uuidV4()
      .pipe(Effect.mapError((cause) => new LinkIconError({ reason: "not-saved", pattern, cause })));
    const file = `${id.replaceAll("-", "")}.${extension}`;
    yield* fs.makeDirectory(dir, { recursive: true }).pipe(
      Effect.andThen(fs.writeFile(path.join(dir, file), bytes, { flag: "wx" })),
      Effect.mapError((cause) => new LinkIconError({ reason: "not-saved", pattern, cause })),
    );
    return file;
  });

  const save = Effect.fn("LinkIcons.save")(function* (input: LinkIconSaveInput) {
    const parsed = parseLinkIconPattern(input.pattern);
    if (parsed === null) {
      return yield* new LinkIconError({ reason: "invalid-pattern", pattern: input.pattern });
    }
    const pattern = parsed.canonical;
    const replaced =
      input.replacePattern === undefined ? null : canonicalPattern(input.replacePattern);
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const current = yield* readRules(pattern);
        const previous =
          current.find((rule) => canonicalPattern(rule.pattern) === replaced) ??
          current.find((rule) => canonicalPattern(rule.pattern) === pattern);
        const file =
          input.image === undefined ? previous?.file : yield* writeImage(pattern, input.image.data);
        if (file === undefined) {
          return yield* new LinkIconError({ reason: "image-required", pattern });
        }
        const next = replaceLinkIconRule(
          current,
          new Set(replaced === null ? [pattern] : [pattern, replaced]),
          { pattern, file },
        );
        const rules = yield* writeRules(pattern, next).pipe(
          Effect.tapError(() =>
            file === previous?.file
              ? Effect.void
              : fs.remove(path.join(dir, file), { force: true }).pipe(Effect.ignore),
          ),
        );
        yield* sweep(rules);
        return { rules };
      }),
    );
  });

  const remove = Effect.fn("LinkIcons.remove")(function* (input: LinkIconRemoveInput) {
    const pattern = canonicalPattern(input.pattern);
    return yield* lock.withPermits(1)(
      Effect.gen(function* () {
        const current = yield* readRules(pattern);
        const next = current.filter((rule) => canonicalPattern(rule.pattern) !== pattern);
        const rules = next.length === current.length ? current : yield* writeRules(pattern, next);
        yield* sweep(rules);
        return { rules };
      }),
    );
  });

  return LinkIconsService.of({ save, remove });
});

export const layer = Layer.effect(LinkIconsService, make);

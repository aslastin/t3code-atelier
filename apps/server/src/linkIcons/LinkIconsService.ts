import {
  LINK_ICON_MAX_BYTES,
  LinkIconError,
  type LinkIconExportResult,
  type LinkIconImportInput,
  type LinkIconImportOutcome,
  type LinkIconImportResult,
  type LinkIconMutationResult,
  type LinkIconRemoveInput,
  type LinkIconRule,
  type LinkIconSaveInput,
} from "@t3tools/contracts";
import { linkIconExtension, parseLinkIconPattern } from "@t3tools/shared/linkIcons";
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
    /**
     * Adds a set of rules in one settings write and never removes a rule the set lacks. A rule
     * whose pattern exists is kept unless `replaceExisting`; a rule that fails a check is skipped.
     */
    readonly importRules: (
      input: LinkIconImportInput,
    ) => Effect.Effect<LinkIconImportResult, LinkIconError>;
    /** Every rule with its image; a rule whose file cannot be read is listed as missing. */
    readonly exportRules: Effect.Effect<LinkIconExportResult, LinkIconError>;
  }
>()("t3/linkIcons/LinkIconsService") {}

const make = Effect.gen(function* () {
  const settings = yield* ServerSettings.ServerSettingsService;
  const config = yield* ServerConfig.ServerConfig;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const random = yield* SecureRandom.SecureRandom;
  // Rule writes and their file changes run one at a time, so no two read the same rules.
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

  /**
   * Deletes the files of `dropped` rules that no saved rule names. Only these: the directory may
   * hold other files, and settings read as defaults after a bad edit must not cost every icon.
   */
  const deleteDropped = Effect.fn("LinkIcons.deleteDropped")(function* (
    dropped: ReadonlyArray<LinkIconRule>,
    rules: ReadonlyArray<LinkIconRule>,
  ) {
    const kept = new Set(rules.map((rule) => rule.file));
    yield* Effect.forEach(
      dropped.filter((rule) => !kept.has(rule.file)),
      (rule) => fs.remove(path.join(dir, rule.file), { force: true }).pipe(Effect.ignore),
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
    // Uninterruptible: a client that drops mid-save must not leave a written file or a stale one.
    return yield* lock.withPermits(1)(
      Effect.uninterruptible(
        Effect.gen(function* () {
          const current = yield* readRules(pattern);
          const previous =
            current.find((rule) => canonicalPattern(rule.pattern) === replaced) ??
            current.find((rule) => canonicalPattern(rule.pattern) === pattern);
          const file =
            input.image === undefined
              ? previous?.file
              : yield* writeImage(pattern, input.image.data);
          if (file === undefined) {
            return yield* new LinkIconError({ reason: "image-required", pattern });
          }
          const replacedPatterns = new Set(replaced === null ? [pattern] : [pattern, replaced]);
          const next = replaceLinkIconRule(current, replacedPatterns, { pattern, file });
          const rules = yield* writeRules(pattern, next).pipe(
            Effect.tapError(() =>
              file === previous?.file
                ? Effect.void
                : fs.remove(path.join(dir, file), { force: true }).pipe(Effect.ignore),
            ),
          );
          yield* deleteDropped(
            current.filter((rule) => replacedPatterns.has(canonicalPattern(rule.pattern))),
            rules,
          );
          return { rules };
        }),
      ),
    );
  });

  const remove = Effect.fn("LinkIcons.remove")(function* (input: LinkIconRemoveInput) {
    const pattern = canonicalPattern(input.pattern);
    return yield* lock.withPermits(1)(
      Effect.uninterruptible(
        Effect.gen(function* () {
          const current = yield* readRules(pattern);
          const dropped = current.filter((rule) => canonicalPattern(rule.pattern) === pattern);
          if (dropped.length === 0) return { rules: current };
          const rules = yield* writeRules(
            pattern,
            current.filter((rule) => !dropped.includes(rule)),
          );
          yield* deleteDropped(dropped, rules);
          return { rules };
        }),
      ),
    );
  });

  const importRules = Effect.fn("LinkIcons.importRules")(function* (input: LinkIconImportInput) {
    return yield* lock.withPermits(1)(
      Effect.uninterruptible(
        Effect.gen(function* () {
          const current = yield* readRules("");
          const existing = new Set(current.map((rule) => canonicalPattern(rule.pattern)));
          const seen = new Set<string>();
          const added: LinkIconRule[] = [];
          const outcomes: LinkIconImportOutcome[] = [];
          const removeAdded = Effect.forEach(
            added,
            (rule) => fs.remove(path.join(dir, rule.file), { force: true }).pipe(Effect.ignore),
            { discard: true },
          );
          for (const entry of input.rules) {
            const parsed = parseLinkIconPattern(entry.pattern);
            if (parsed === null) {
              outcomes.push({
                pattern: entry.pattern,
                outcome: "skipped",
                reason: "invalid-pattern",
              });
              continue;
            }
            const pattern = parsed.canonical;
            if (seen.has(pattern)) {
              outcomes.push({ pattern, outcome: "skipped", reason: "duplicate-pattern" });
              continue;
            }
            seen.add(pattern);
            const replaces = existing.has(pattern);
            if (replaces && !input.replaceExisting) {
              outcomes.push({ pattern, outcome: "kept" });
              continue;
            }
            const written = yield* writeImage(pattern, entry.image.data).pipe(
              Effect.map((file) => ({ file, reason: null })),
              Effect.catchIf(
                (error) => error.reason !== "not-saved",
                (error) => Effect.succeed({ file: null, reason: error.reason }),
              ),
              Effect.tapError(() => removeAdded),
            );
            if (written.file === null) {
              outcomes.push({ pattern, outcome: "skipped", reason: written.reason });
              continue;
            }
            added.push({ pattern, file: written.file });
            outcomes.push({ pattern, outcome: replaces ? "replaced" : "added" });
          }
          if (added.length === 0) return { rules: current, outcomes };
          const next = added.reduce(
            (rules, rule) => replaceLinkIconRule(rules, new Set([rule.pattern]), rule),
            current,
          );
          const rules = yield* writeRules("", next).pipe(Effect.tapError(() => removeAdded));
          const replacedPatterns = new Set(added.map((rule) => rule.pattern));
          yield* deleteDropped(
            current.filter((rule) => replacedPatterns.has(canonicalPattern(rule.pattern))),
            rules,
          );
          return { rules, outcomes };
        }),
      ),
    );
  });

  const exportRules = lock
    .withPermits(1)(
      Effect.gen(function* () {
        const current = yield* readRules("");
        const rules: Array<{ pattern: string; image: { data: string } }> = [];
        const missing: string[] = [];
        for (const rule of current) {
          const bytes = yield* fs
            .readFile(path.join(dir, rule.file))
            .pipe(Effect.orElseSucceed(() => null));
          if (bytes === null) missing.push(rule.pattern);
          else
            rules.push({
              pattern: rule.pattern,
              image: { data: Buffer.from(bytes).toString("base64") },
            });
        }
        return { rules, missing };
      }),
    )
    .pipe(Effect.withSpan("LinkIcons.exportRules"));

  return LinkIconsService.of({ save, remove, importRules, exportRules });
});

export const layer = Layer.effect(LinkIconsService, make);

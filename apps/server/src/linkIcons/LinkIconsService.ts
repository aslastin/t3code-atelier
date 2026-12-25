import {
  LINK_ICON_MAX_BYTES,
  type LinkIcon,
  LinkIconError,
  type LinkIconExportResult,
  type LinkIconImportInput,
  type LinkIconImportOutcome,
  type LinkIconImportResult,
  type LinkIconMutationResult,
  type LinkIconRemoveInput,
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

/** The index of the icon that holds each site or page. */
function patternOwners(icons: ReadonlyArray<LinkIcon>): Map<string, number> {
  const owners = new Map<string, number>();
  icons.forEach((icon, index) => {
    for (const pattern of icon.patterns) owners.set(canonicalPattern(pattern), index);
  });
  return owners;
}

export class LinkIconsService extends Context.Service<
  LinkIconsService,
  {
    /**
     * Adds an icon, or gives the icon that holds the first of `editing` the new sites and pages.
     * A site or page that another icon holds is refused.
     */
    readonly save: (
      input: LinkIconSaveInput,
    ) => Effect.Effect<LinkIconMutationResult, LinkIconError>;
    /**
     * Removes sites and pages from whichever icons hold them; an icon left with none is deleted
     * with its file. Removing what is not there changes nothing.
     */
    readonly remove: (
      input: LinkIconRemoveInput,
    ) => Effect.Effect<LinkIconMutationResult, LinkIconError>;
    /**
     * Adds a set of icons in one settings write and never removes an icon the set lacks. A site
     * or page another icon holds stays there unless `replaceExisting`; then it moves, and an icon
     * left with none is deleted. An icon that fails a check is skipped.
     */
    readonly importIcons: (
      input: LinkIconImportInput,
    ) => Effect.Effect<LinkIconImportResult, LinkIconError>;
    /** Every icon with its image; the sites of an icon whose file cannot be read are missing. */
    readonly exportIcons: Effect.Effect<LinkIconExportResult, LinkIconError>;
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

  const readIcons = (pattern: string) =>
    settings.getSettings.pipe(
      Effect.map((current) => current.linkIcons),
      Effect.mapError((cause) => new LinkIconError({ reason: "not-saved", pattern, cause })),
    );

  const writeIcons = (pattern: string, icons: ReadonlyArray<LinkIcon>) =>
    settings.updateSettings({ linkIcons: icons }).pipe(
      Effect.map((saved) => saved.linkIcons),
      Effect.mapError((cause) => new LinkIconError({ reason: "not-saved", pattern, cause })),
    );

  const removeFiles = (files: ReadonlyArray<string>) =>
    Effect.forEach(
      files,
      (file) => fs.remove(path.join(dir, file), { force: true }).pipe(Effect.ignore),
      { discard: true },
    );

  /**
   * Deletes the files of `dropped` icons that no saved icon names. Only these: the directory may
   * hold other files, and settings read as defaults after a bad edit must not cost every icon.
   */
  const deleteDropped = Effect.fn("LinkIcons.deleteDropped")(function* (
    dropped: ReadonlyArray<string>,
    icons: ReadonlyArray<LinkIcon>,
  ) {
    const kept = new Set(icons.map((icon) => icon.file));
    yield* removeFiles(dropped.filter((file) => !kept.has(file)));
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
    const patterns: string[] = [];
    for (const entry of input.patterns) {
      const parsed = parseLinkIconPattern(entry);
      if (parsed === null) {
        return yield* new LinkIconError({ reason: "invalid-pattern", pattern: entry });
      }
      if (patterns.includes(parsed.canonical)) {
        return yield* new LinkIconError({
          reason: "duplicate-pattern",
          pattern: parsed.canonical,
        });
      }
      patterns.push(parsed.canonical);
    }
    const first = patterns[0]!;
    // Uninterruptible: a client that drops mid-save must not leave a written file or a stale one.
    return yield* lock.withPermits(1)(
      Effect.uninterruptible(
        Effect.gen(function* () {
          const current = yield* readIcons(first);
          const owners = patternOwners(current);
          const editedIndex =
            (input.editing ?? [])
              .map((pattern) => owners.get(canonicalPattern(pattern)))
              .find((index) => index !== undefined) ?? -1;
          for (const pattern of patterns) {
            const owner = owners.get(pattern);
            if (owner !== undefined && owner !== editedIndex) {
              return yield* new LinkIconError({
                reason: "pattern-taken",
                pattern,
                takenBy: current[owner]!.patterns[0]!,
              });
            }
          }
          const previous = editedIndex < 0 ? undefined : current[editedIndex];
          const file =
            input.image === undefined ? previous?.file : yield* writeImage(first, input.image.data);
          if (file === undefined) {
            return yield* new LinkIconError({ reason: "image-required", pattern: first });
          }
          const icon = { patterns, file };
          const next =
            previous === undefined
              ? [...current, icon]
              : current.map((entry, index) => (index === editedIndex ? icon : entry));
          const icons = yield* writeIcons(first, next).pipe(
            Effect.tapError(() => (file === previous?.file ? Effect.void : removeFiles([file]))),
          );
          if (previous !== undefined && previous.file !== file) {
            yield* deleteDropped([previous.file], icons);
          }
          return { icons };
        }),
      ),
    );
  });

  const remove = Effect.fn("LinkIcons.remove")(function* (input: LinkIconRemoveInput) {
    const removed = new Set(input.patterns.map(canonicalPattern));
    const first = input.patterns[0]!;
    return yield* lock.withPermits(1)(
      Effect.uninterruptible(
        Effect.gen(function* () {
          const current = yield* readIcons(first);
          const next: LinkIcon[] = [];
          const dropped: string[] = [];
          let changed = false;
          for (const icon of current) {
            const patterns = icon.patterns.filter(
              (pattern) => !removed.has(canonicalPattern(pattern)),
            );
            if (patterns.length === icon.patterns.length) {
              next.push(icon);
              continue;
            }
            changed = true;
            if (patterns.length === 0) dropped.push(icon.file);
            else next.push({ patterns, file: icon.file });
          }
          if (!changed) return { icons: current };
          const icons = yield* writeIcons(first, next);
          yield* deleteDropped(dropped, icons);
          return { icons };
        }),
      ),
    );
  });

  const importIcons = Effect.fn("LinkIcons.importIcons")(function* (input: LinkIconImportInput) {
    return yield* lock.withPermits(1)(
      Effect.uninterruptible(
        Effect.gen(function* () {
          const current = yield* readIcons("");
          const owners = patternOwners(current);
          // Sites and pages that move from an existing icon to an imported one.
          const moved = new Set<string>();
          const seen = new Set<string>();
          const added: LinkIcon[] = [];
          const outcomes: LinkIconImportOutcome[] = [];
          const removeAdded = Effect.suspend(() => removeFiles(added.map((icon) => icon.file)));
          for (const entry of input.icons) {
            const valid: string[] = [];
            let reason: "invalid-pattern" | "duplicate-pattern" = "invalid-pattern";
            for (const pattern of entry.patterns) {
              const canonical = parseLinkIconPattern(pattern)?.canonical;
              if (canonical === undefined) continue;
              if (seen.has(canonical)) {
                reason = "duplicate-pattern";
                continue;
              }
              seen.add(canonical);
              valid.push(canonical);
            }
            if (valid.length === 0) {
              outcomes.push({ patterns: [], outcome: "skipped", reason });
              continue;
            }
            const taken = valid.filter((pattern) => owners.has(pattern));
            const patterns = input.replaceExisting
              ? valid
              : valid.filter((pattern) => !owners.has(pattern));
            if (patterns.length === 0) {
              outcomes.push({ patterns: [], outcome: "kept" });
              continue;
            }
            const written = yield* writeImage(patterns[0]!, entry.image.data).pipe(
              Effect.map((file) => ({ file, reason: null })),
              Effect.catchIf(
                (error) => error.reason !== "not-saved",
                (error) => Effect.succeed({ file: null, reason: error.reason }),
              ),
              Effect.tapError(() => removeAdded),
            );
            if (written.file === null) {
              outcomes.push({ patterns: [], outcome: "skipped", reason: written.reason });
              continue;
            }
            added.push({ patterns, file: written.file });
            const replaces = input.replaceExisting && taken.length > 0;
            if (replaces) for (const pattern of taken) moved.add(pattern);
            outcomes.push({ patterns, outcome: replaces ? "replaced" : "added" });
          }
          if (added.length === 0) return { icons: current, outcomes };
          const kept: LinkIcon[] = [];
          const dropped: string[] = [];
          for (const icon of current) {
            const patterns = icon.patterns.filter(
              (pattern) => !moved.has(canonicalPattern(pattern)),
            );
            if (patterns.length === icon.patterns.length) kept.push(icon);
            else if (patterns.length === 0) dropped.push(icon.file);
            else kept.push({ patterns, file: icon.file });
          }
          const icons = yield* writeIcons("", [...kept, ...added]).pipe(
            Effect.tapError(() => removeAdded),
          );
          yield* deleteDropped(dropped, icons);
          return { icons, outcomes };
        }),
      ),
    );
  });

  const exportIcons = lock
    .withPermits(1)(
      Effect.gen(function* () {
        const current = yield* readIcons("");
        const icons: Array<{ patterns: ReadonlyArray<string>; image: { data: string } }> = [];
        const missing: string[] = [];
        for (const icon of current) {
          const bytes = yield* fs
            .readFile(path.join(dir, icon.file))
            .pipe(Effect.orElseSucceed(() => null));
          if (bytes === null) missing.push(...icon.patterns);
          else
            icons.push({
              patterns: icon.patterns,
              image: { data: Buffer.from(bytes).toString("base64") },
            });
        }
        return { icons, missing };
      }),
    )
    .pipe(Effect.withSpan("LinkIcons.exportIcons"));

  return LinkIconsService.of({ save, remove, importIcons, exportIcons });
});

export const layer = Layer.effect(LinkIconsService, make);

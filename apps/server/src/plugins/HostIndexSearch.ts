import {
  ProjectReadHostFileError,
  type HostPluginSearchContentsOutput,
  type ProjectReadHostFileInput,
  type ProjectReadHostFileResult,
  type ProjectSearchHostInput,
  type ProjectSearchHostResult,
} from "@t3tools/contracts";
import {
  compileRemoteMatch,
  remoteMatchGroups,
} from "@t3tools/source-control-core/shared/hostPlugin";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import { HostPluginDrivers } from "./HostPluginDrivers.ts";
import { makeHostRequestQueue, type HostRequestTicket } from "./hostRequestQueue.ts";
import type { HostIndexRequest } from "./ManifestSourceControlDriver.ts";
import { VcsPluginDrivers } from "./VcsPluginDrivers.ts";

// A field's query waits this long for a newer one before the host is asked.
const TYPING_PAUSE_MS = 100;
// As the local search shows a line; a match past it has no range.
const LINE_MAX_LENGTH = 512;

/**
 * Atelier fork: published files of a VCS plugin's repository, found through the index of the
 * host plugin serving it. Nothing here reads the checkout: a search is one plugin command, and
 * listing matches reads no file from the host.
 */
export class HostIndexSearch extends Context.Service<
  HostIndexSearch,
  {
    /** A host that fails, or cannot honor the query, is a result: local search is not its to break. */
    readonly search: (input: ProjectSearchHostInput) => Effect.Effect<ProjectSearchHostResult>;
    /** One published file's text at an exact revision or a named ref. */
    readonly readFile: (
      input: ProjectReadHostFileInput,
    ) => Effect.Effect<ProjectReadHostFileResult, ProjectReadHostFileError>;
  }
>()("t3/plugins/HostIndexSearch") {}

const NONE: ProjectSearchHostResult = {
  status: "none",
  entries: [],
  matches: [],
  truncated: false,
};
const SUPERSEDED: ProjectSearchHostResult = { ...NONE, status: "superseded" };

/** One key for requests the host would answer alike, so they share a call. */
const requestKey = (...parts: ReadonlyArray<string | number | boolean>) => parts.join("\0");

const isSafePath = (candidate: string) =>
  !candidate.startsWith("/") &&
  // A drive letter makes a path absolute where the plugin runs on Windows.
  !/^[A-Za-z]:/.test(candidate) &&
  !/[\0\r\n\\]/.test(candidate) &&
  candidate.split("/").every((segment) => segment !== "" && segment !== "." && segment !== "..");

/**
 * The repository-relative `candidate` as a path from the project folder, or null when it lies
 * outside it or is not a plain relative path.
 */
function hostPathInProject(candidate: string, projectPath: string): string | null {
  if (!isSafePath(candidate)) return null;
  if (projectPath === "") return candidate;
  const prefix = `${projectPath}/`;
  return candidate.startsWith(prefix) && candidate.length > prefix.length
    ? candidate.slice(prefix.length)
    : null;
}

/** A plugin counts a range in characters; a client marks it in UTF-16 units of the shown line. */
function matchRangesOf(
  text: string,
  ranges: ReadonlyArray<readonly [number, number]> | undefined,
): Array<{ start: number; end: number }> {
  if (ranges === undefined || ranges.length === 0) return [];
  // The UTF-16 offset each character starts at, and the end of the text.
  const offsets: number[] = [];
  let unit = 0;
  for (const character of text) {
    offsets.push(unit);
    unit += character.length;
  }
  offsets.push(unit);
  return ranges.flatMap(([from, to]) => {
    const start = offsets[from];
    const end = offsets[to];
    return start === undefined || end === undefined || end <= start ? [] : [{ start, end }];
  });
}

/** A search answer's lines as clients show them, those outside the project folder dropped. */
function hostMatchesInProject(
  printed: HostPluginSearchContentsOutput["matches"],
  projectPath: string,
  limit: number,
): ProjectSearchHostResult["matches"] {
  const matches: Array<ProjectSearchHostResult["matches"][number]> = [];
  for (const match of printed) {
    if (matches.length >= limit) break;
    const relative = hostPathInProject(match.path, projectPath);
    if (relative === null) continue;
    const line = match.text.replace(/\r?\n$/, "");
    const lineContent = line.slice(
      0,
      splitsSurrogatePair(line, LINE_MAX_LENGTH) ? LINE_MAX_LENGTH - 1 : LINE_MAX_LENGTH,
    );
    matches.push({
      path: relative,
      lineNumber: match.line,
      lineContent,
      matchRanges: matchRangesOf(lineContent, match.ranges),
    });
  }
  return matches;
}

const make = Effect.gen(function* () {
  const registry = yield* VcsDriverRegistry.VcsDriverRegistry;
  const providers = yield* SourceControlProviderRegistry.SourceControlProviderRegistry;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const vcsPlugins = Option.getOrUndefined(yield* Effect.serviceOption(VcsPluginDrivers));
  const hostPlugins = Option.getOrUndefined(yield* Effect.serviceOption(HostPluginDrivers));
  const queue = yield* makeHostRequestQueue({ pauseMs: TYPING_PAUSE_MS });

  const indexOf = (kind: string) =>
    hostPlugins?.entries().find((host) => host.kind === kind && host.instance?.index != null);

  /** The host index serving the VCS plugin's repository at `cwd`, and where the project is in it. */
  const locate = Effect.fn("HostIndexSearch.locate")(function* (cwd: string) {
    // Before anything is asked of the folder: without an index, a search costs nothing.
    if (
      vcsPlugins === undefined ||
      !vcsPlugins.hasAny() ||
      hostPlugins === undefined ||
      !hostPlugins.entries().some((host) => host.instance?.index != null)
    )
      return null;
    const handle = yield* registry.detect({ cwd }).pipe(Effect.orElseSucceed(() => null));
    // Built-in search covers a Git repository whole; a host adds nothing to it.
    if (handle === null || vcsPlugins.describe(handle.kind) === undefined) return null;
    const served = yield* providers.resolveHandle({ cwd }).pipe(Effect.orElseSucceed(() => null));
    const context = served?.context ?? null;
    if (context === null) return null;
    const entry = indexOf(context.provider.kind);
    const index = entry?.instance?.index;
    if (entry === undefined || index == null) return null;
    const real = (folder: string) =>
      fileSystem.realPath(folder).pipe(Effect.orElseSucceed(() => path.resolve(folder)));
    const root = yield* real(handle.repository.rootPath);
    const relative = path.relative(root, yield* real(cwd));
    if (relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative))
      return null;
    const repository = remoteMatchGroups(
      compileRemoteMatch(entry.data.remoteMatch),
      context.remoteUrl,
    )?.repository;
    return {
      kind: entry.kind,
      index,
      context,
      root,
      projectPath: relative.split(path.sep).join("/"),
      repository,
    };
  });

  const search: HostIndexSearch["Service"]["search"] = (input) =>
    Effect.suspend(() => {
      // The field's place in line is the moment its request arrived, before anything it awaits.
      const ticket = queue.enter(input.field);
      return searchWith(input, ticket).pipe(
        Effect.ensuring(Effect.sync(() => queue.leave(ticket))),
      );
    });

  const searchWith = Effect.fn("HostIndexSearch.search")(function* (
    input: ProjectSearchHostInput,
    ticket: HostRequestTicket,
  ) {
    // `@` alone, or with only the characters that start a path, asks no host.
    const query =
      input.target === "entries" ? input.query.trim().replace(/^[@./]+/, "") : input.query;
    if (query.trim() === "") return NONE;
    const located = yield* locate(input.cwd);
    if (located === null || !located.index.targets.includes(input.target)) return NONE;
    const { index, kind, context, projectPath } = located;
    const request: HostIndexRequest = {
      repositoryRoot: located.root,
      projectPath,
      query,
      limit: input.limit,
      ...(input.target === "contents"
        ? {
            caseSensitive: input.caseSensitive === true,
            wholeWord: input.wholeWord === true,
            regex: input.useRegex === true,
          }
        : {}),
    };
    const source = (printed: { readonly ref: string; readonly indexRevision?: string }) => ({
      provider: kind,
      ref: printed.ref,
      ...(printed.indexRevision === undefined ? {} : { indexRevision: printed.indexRevision }),
      ...(located.repository === undefined ? {} : { repository: located.repository }),
      projectPath,
      readsFiles: index.readFile !== null,
    });
    const run: Effect.Effect<ProjectSearchHostResult, { readonly detail: string }> =
      input.target === "entries"
        ? index.searchEntries({ cwd: input.cwd, context, request }).pipe(
            Effect.map((printed) => {
              const paths = new Set<string>();
              for (const entry of printed.entries) {
                const relative = hostPathInProject(entry.path, projectPath);
                if (relative !== null) paths.add(relative);
              }
              const entries = [...paths].slice(0, input.limit).map((entry) => ({ path: entry }));
              return {
                status: "ok" as const,
                provider: kind,
                source: source(printed),
                entries,
                matches: [],
                truncated: printed.truncated === true || paths.size > input.limit,
              };
            }),
          )
        : index.searchContents({ cwd: input.cwd, context, request }).pipe(
            Effect.map((printed) =>
              printed.unsupported !== undefined && printed.unsupported.length > 0
                ? {
                    status: "unsupported" as const,
                    provider: kind,
                    unsupported: printed.unsupported,
                    entries: [],
                    matches: [],
                    truncated: false,
                  }
                : {
                    status: "ok" as const,
                    provider: kind,
                    source: source(printed),
                    entries: [],
                    matches: hostMatchesInProject(printed.matches, projectPath, input.limit),
                    truncated: printed.truncated === true || printed.matches.length > input.limit,
                  },
            ),
          );
    return yield* queue
      .submit({
        host: kind,
        intervalMs: index.intervalMs,
        key: requestKey(kind, context.remoteUrl, input.target, ...Object.values(request)),
        ticket,
        run,
      })
      .pipe(
        Effect.map((outcome) => (outcome._tag === "Done" ? outcome.value : SUPERSEDED)),
        Effect.catch((error) =>
          Effect.succeed({
            ...NONE,
            status: "failed" as const,
            provider: kind,
            detail: error.detail,
          }),
        ),
      );
  });

  const readFile: HostIndexSearch["Service"]["readFile"] = Effect.fn("HostIndexSearch.readFile")(
    function* (input) {
      const refuse = (message: string, cause?: unknown) =>
        new ProjectReadHostFileError({
          cwd: input.cwd,
          relativePath: input.relativePath,
          message,
          ...(cause === undefined ? {} : { cause }),
        });
      const located = yield* locate(input.cwd);
      const read = located?.index.readFile;
      if (located == null || read == null)
        return yield* refuse("No host plugin reads published files for this folder.");
      if (!isSafePath(input.relativePath))
        return yield* refuse("The path must be relative to the project folder.");
      const repositoryPath =
        located.projectPath === ""
          ? input.relativePath
          : `${located.projectPath}/${input.relativePath}`;
      // Both reach the plugin's command as arguments, where a leading dash reads as an option.
      if (repositoryPath.startsWith("-") || !/^[^-\s][^\0\r\n]*$/.test(input.ref))
        return yield* refuse("The file or the revision cannot be named to the host.");
      const outcome = yield* queue
        .submit({
          host: located.kind,
          intervalMs: located.index.intervalMs,
          key: requestKey(
            located.kind,
            located.context.remoteUrl,
            "read",
            repositoryPath,
            input.ref,
          ),
          run: read({
            cwd: input.cwd,
            context: located.context,
            path: repositoryPath,
            ref: input.ref,
          }),
        })
        .pipe(Effect.mapError((error) => refuse(error.detail.trim() || error.message, error)));
      // A read names no field, so nothing replaces it.
      if (outcome._tag !== "Done") return yield* refuse("The read was replaced by a newer one.");
      return outcome.value;
    },
  );

  return HostIndexSearch.of({ search, readFile });
});

export const layer = Layer.effect(HostIndexSearch, make);

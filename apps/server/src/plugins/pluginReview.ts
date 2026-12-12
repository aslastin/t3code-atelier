// oxlint-disable effecttsgo/node-builtin-import -- Synchronous digests of patches.
import * as NodeCrypto from "node:crypto";

import {
  GitCommandError,
  type ReviewDiffPreviewSource,
  type ReviewDiffPreviewSourceKind,
  type VcsPluginListCommitsOutput,
  type VcsPluginManifest,
} from "@t3tools/contracts";
import * as Cache from "effect/Cache";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import type { VcsReviewOps } from "../vcs/VcsDriver.ts";
import { readReviewPatch, reviewFileKey } from "./pluginCheckpoints.ts";

// As Git's review previews: a bounded patch for a whole view, a larger one for a single file.
const PREVIEW_PATCH_MAX_BYTES = 120_000;
const FILE_PATCH_MAX_BYTES = 1024 * 1024;
const COMMIT_LIMIT = 100;
const SUBJECT_LIMIT = 300;

const PATCH_COMMANDS = {
  "working-tree": "diff",
  "branch-range": "diffBranch",
  commit: "diffCommit",
} as const;

export type PluginPatchTarget =
  | { readonly kind: "working-tree" }
  | { readonly kind: "branch-range"; readonly baseRef: string }
  | { readonly kind: "commit"; readonly revision: string };

/** The diff panel views a manifest's commands allow. */
export const pluginReviewSources = (
  manifest: VcsPluginManifest,
): ReadonlyArray<ReviewDiffPreviewSourceKind> => [
  ...(manifest.commands.diff ? (["working-tree"] as const) : []),
  // The base to compare with comes from `listRefs`: picked in Changes, or the one it marks default.
  ...(manifest.commands.listRefs && manifest.commands.diffBranch
    ? (["branch-range"] as const)
    : []),
  ...(manifest.commands.listRefs &&
  manifest.commands.diffBranch &&
  manifest.commands.listCommits &&
  manifest.commands.diffCommit
    ? (["commit"] as const)
    : []),
];

/** The views whose unchanged lines the commands can read: each needs `readFile` and its base. */
export const pluginExpandableReviewSources = (
  manifest: VcsPluginManifest,
): ReadonlyArray<ReviewDiffPreviewSourceKind> =>
  manifest.commands.readFile === undefined
    ? []
    : pluginReviewSources(manifest).filter((source) =>
        source === "working-tree"
          ? manifest.commands.listChangedFiles !== undefined
          : source === "branch-range"
            ? manifest.commands.findMergeBase !== undefined
            : true,
      );

export interface PluginReviewInput {
  readonly manifest: VcsPluginManifest;
  /** Shows a broken patch on the plugin's row in Settings. */
  readonly reportError: (operation: string, message: string) => Effect.Effect<void>;
  /** Prints the patch `diff`, `diffBranch` or `diffCommit` gives for the target. */
  readonly readPatch: (
    cwd: string,
    target: PluginPatchTarget,
    ignoreWhitespace: boolean,
  ) => Effect.Effect<string, GitCommandError>;
  /** `readFile`: a file at a revision. */
  readonly readFileAt: (
    cwd: string,
    revision: string,
    path: string,
  ) => Effect.Effect<string, GitCommandError>;
  /** A file in the checkout, by its path from the repository root. */
  readonly readCheckoutFile: (cwd: string, path: string) => Effect.Effect<string, GitCommandError>;
  /** The revision `listChangedFiles` reports the checkout's changes from. */
  readonly checkoutRevision: (cwd: string) => Effect.Effect<string, GitCommandError>;
  /** `findMergeBase`: where the branch left `baseRef`. */
  readonly findMergeBase: (cwd: string, baseRef: string) => Effect.Effect<string, GitCommandError>;
  readonly listCommits: (
    cwd: string,
    baseRef: string,
  ) => Effect.Effect<typeof VcsPluginListCommitsOutput.Type, GitCommandError>;
  readonly listRefs: (
    cwd: string,
  ) => Effect.Effect<
    ReadonlyArray<{ readonly name: string; readonly default?: boolean; readonly remote?: boolean }>,
    GitCommandError
  >;
}

/** Whole file sections up to `limit` bytes; a single section too large is cut at a line. */
function boundPatch(patch: string, limit: number) {
  if (Buffer.byteLength(patch) <= limit) return { diff: patch, truncated: false };
  let kept = "";
  for (const section of patch.split(/(?<![^\n])(?=diff --git )/)) {
    if (Buffer.byteLength(kept + section) > limit) break;
    kept += section;
  }
  if (kept === "") {
    const head = Buffer.from(patch).subarray(0, limit).toString("utf8");
    kept = head.slice(0, head.lastIndexOf("\n") + 1);
  }
  return { diff: kept, truncated: true };
}

/**
 * As Git's automatic base: the default branch, its remote-tracking copy first since a local one
 * may be behind.
 */
export const pickDefaultBaseRef = (
  refs: ReadonlyArray<{
    readonly name: string;
    readonly default?: boolean;
    readonly remote?: boolean;
  }>,
) =>
  (
    refs.find((ref) => ref.default === true && ref.remote === true) ??
    refs.find((ref) => ref.default === true)
  )?.name ?? null;

// The cache's key: a string, so equal requests share an entry.
const patchKey = (cwd: string, target: PluginPatchTarget, ignoreWhitespace: boolean) =>
  JSON.stringify([cwd, target, ignoreWhitespace]);
const fromPatchKey = (key: string) => JSON.parse(key) as [string, PluginPatchTarget, boolean];
const mergeBaseKey = (cwd: string, baseRef: string) => JSON.stringify([cwd, baseRef]);
const fromMergeBaseKey = (key: string) => JSON.parse(key) as [string, string];

const digest = (text: string) => NodeCrypto.createHash("sha256").update(text).digest("hex");

export const makePluginReview = Effect.fn("pluginReview.make")(function* (
  input: PluginReviewInput,
) {
  const { manifest } = input;
  const kind = manifest.id;
  const sources = pluginReviewSources(manifest);
  if (sources.length === 0) return undefined;

  const refuse = (operation: string, cwd: string, detail: string) =>
    new GitCommandError({
      vcs: kind,
      operation: `${kind}.${operation}`,
      command: operation,
      cwd,
      detail,
    });
  // A plugin CLI could read a value that starts with a dash as one of its options.
  const checkArgument = (operation: string, cwd: string, name: string, value: string) =>
    value.startsWith("-")
      ? Effect.fail(refuse(operation, cwd, `A ${name} cannot start with "-".`))
      : Effect.void;

  // A patch is read and indexed once; a file's request takes its sections from there.
  // Where the branch left its base, for each file the Changes view expands: kept as long as the
  // branch patch it belongs to, which drops it whenever diffBranch runs again.
  const mergeBases = yield* Cache.makeWith(
    (key: string) => {
      const [cwd, baseRef] = fromMergeBaseKey(key);
      const detail = `findMergeBase printed no revision for ${baseRef}.`;
      return input.findMergeBase(cwd, baseRef).pipe(
        Effect.map((revision) => revision.trim()),
        Effect.filterOrElse(
          (revision) => revision !== "",
          () =>
            input
              .reportError("findMergeBase", detail)
              .pipe(Effect.andThen(Effect.fail(refuse("findMergeBase", cwd, detail)))),
        ),
      );
    },
    { capacity: 8, timeToLive: (exit) => (Exit.isSuccess(exit) ? "10 minutes" : 0) },
  );

  // Reading the checkout's revision can be slow; a view's files share one, until it refreshes.
  const checkoutRevisions = yield* Cache.makeWith((cwd: string) => input.checkoutRevision(cwd), {
    capacity: 4,
    timeToLive: (exit) => (Exit.isSuccess(exit) ? "1 minute" : 0),
  });

  const load = Effect.fnUntraced(function* (
    cwd: string,
    target: PluginPatchTarget,
    ignoreWhitespace: boolean,
  ) {
    // Before and after: an expansion while the patch is read may cache the revision it starts
    // from as it was before.
    const dropStart =
      target.kind === "branch-range"
        ? Cache.invalidate(mergeBases, mergeBaseKey(cwd, target.baseRef))
        : target.kind === "working-tree"
          ? Cache.invalidate(checkoutRevisions, cwd)
          : Effect.void;
    yield* dropStart;
    const read = readReviewPatch(yield* input.readPatch(cwd, target, ignoreWhitespace));
    yield* dropStart;
    // A part no file names would drop out of the list, and the view would look empty.
    if (read.unreadable > 0) {
      const command = PATCH_COMMANDS[target.kind];
      const detail = `${command} printed ${read.unreadable === 1 ? "a part" : `${read.unreadable} parts`} that no file names: print only a Git-format patch, with a/ and b/ path prefixes.`;
      yield* input.reportError(command, detail);
      return yield* refuse(command, cwd, detail);
    }
    return read;
  });
  // A view's per-file requests reuse the patch its preview just read, instead of running the
  // plugin once per file.
  const patches = yield* Cache.makeWith((key: string) => load(...fromPatchKey(key)), {
    capacity: 4,
    timeToLive: (exit) => (Exit.isSuccess(exit) ? "1 minute" : 0),
  });

  const defaultBaseRef = (cwd: string) => input.listRefs(cwd).pipe(Effect.map(pickDefaultBaseRef));

  const expandable = pluginExpandableReviewSources(manifest);
  const readSource = Effect.fnUntraced(function* (
    cwd: string,
    sourceKind: ReviewDiffPreviewSourceKind,
    target: PluginPatchTarget,
    request: Parameters<VcsReviewOps["getDiffPreview"]>[0],
  ) {
    const ignoreWhitespace = request.ignoreWhitespace === true;
    const key = patchKey(cwd, target, ignoreWhitespace);
    const patch = yield* Cache.get(patches, key);
    const fileKey =
      request.file === undefined
        ? undefined
        : reviewFileKey(request.file.path, request.file.previousPath);
    const scoped = fileKey === undefined ? patch.text : (patch.sections.get(fileKey) ?? "");
    const fileStat = fileKey === undefined ? undefined : patch.files.get(fileKey);
    const deferred = request.metadataOnly === true && request.file === undefined;
    const bounded = deferred
      ? { diff: "", truncated: false }
      : boundPatch(scoped, request.file ? FILE_PATCH_MAX_BYTES : PREVIEW_PATCH_MAX_BYTES);
    const baseRef = target.kind === "branch-range" ? target.baseRef : null;
    return {
      id: target.kind === "commit" ? target.revision : sourceKind,
      kind: sourceKind,
      title:
        target.kind === "commit"
          ? `Commit ${target.revision.slice(0, 7)}`
          : sourceKind === "working-tree"
            ? "Uncommitted"
            : baseRef
              ? `Changes vs ${baseRef}`
              : "Changes",
      baseRef,
      headRef: target.kind === "commit" ? target.revision : null,
      diff: bounded.diff,
      files: fileKey === undefined ? [...patch.files.values()] : fileStat ? [fileStat] : [],
      diffHash: digest(scoped),
      truncated: bounded.truncated,
      ...(deferred ? { patchesDeferred: true } : {}),
    } satisfies ReviewDiffPreviewSource;
  });

  // A preview reads afresh: only a read it starts knows of the change that prompted it. It drops
  // its cached patches once, before any wait: a file's read meanwhile then starts the newest
  // read, which the preview joins, and an older read finishing late stays out of the cache.
  const dropPatches = Effect.fnUntraced(function* (
    cwd: string,
    kinds: ReadonlyArray<PluginPatchTarget["kind"]>,
  ) {
    if (kinds.includes("working-tree")) yield* Cache.invalidate(checkoutRevisions, cwd);
    if (kinds.includes("branch-range"))
      for (const key of Array.from(yield* Cache.keys(mergeBases)))
        if (fromMergeBaseKey(key)[0] === cwd) yield* Cache.invalidate(mergeBases, key);
    for (const key of Array.from(yield* Cache.keys(patches))) {
      const [keyCwd, target] = fromPatchKey(key);
      if (keyCwd === cwd && kinds.includes(target.kind)) yield* Cache.invalidate(patches, key);
    }
  });

  const unsupported = (cwd: string, view: string) =>
    refuse("review", cwd, `${manifest.label} has no command for the ${view} view.`);

  const getDiffPreview: VcsReviewOps["getDiffPreview"] = Effect.fn("pluginReview.getDiffPreview")(
    function* (request) {
      const { cwd } = request;
      if (request.sourceKind && request.file && request.file.sourceKind !== request.sourceKind)
        return yield* refuse("review", cwd, "Review source selectors must agree.");
      const generatedAt = yield* DateTime.now;
      if (request.commitSha !== undefined || request.file?.sourceKind === "commit") {
        if (!request.commitSha || (request.file && request.file.sourceKind !== "commit"))
          return yield* refuse("diffCommit", cwd, "Selected commit request is invalid.");
        if (!sources.includes("commit")) return yield* unsupported(cwd, "commit");
        yield* checkArgument("diffCommit", cwd, "revision", request.commitSha);
        const target = { kind: "commit", revision: request.commitSha } as const;
        const commitSha = request.commitSha;
        // The parent names where the unchanged lines are read; without it they cannot be.
        const parent =
          request.file === undefined && expandable.includes("commit")
            ? Effect.gen(function* () {
                const baseRef = request.baseRef ?? (yield* defaultBaseRef(cwd));
                if (baseRef === null || baseRef.startsWith("-")) return null;
                const { commits } = yield* input.listCommits(cwd, baseRef);
                return commits.find((commit) => commit.revision === commitSha)?.parent ?? null;
              }).pipe(Effect.orElseSucceed(() => null))
            : Effect.succeed(null);
        if (request.file === undefined)
          yield* Cache.invalidate(
            patches,
            patchKey(cwd, target, request.ignoreWhitespace === true),
          );
        const [source, parentRevision] = yield* Effect.all(
          [readSource(cwd, "commit", target, request), parent],
          { concurrency: 2 },
        );
        return { cwd, generatedAt, sources: [{ ...source, baseRef: parentRevision }] };
      }
      const requested = request.file?.sourceKind ?? request.sourceKind;
      if (requested !== undefined && !sources.includes(requested))
        return yield* unsupported(cwd, requested === "working-tree" ? "uncommitted" : "branch");
      const kinds = requested ? [requested] : sources.filter((source) => source !== "commit");
      // Changes without a base shows the uncommitted changes, so their patch goes too.
      if (request.file === undefined)
        yield* dropPatches(cwd, [
          ...kinds,
          ...(kinds.includes("branch-range") && request.baseRef === undefined
            ? (["working-tree"] as const)
            : []),
        ]);
      const read = Effect.fnUntraced(function* (sourceKind: ReviewDiffPreviewSourceKind) {
        if (sourceKind !== "branch-range")
          return yield* readSource(cwd, sourceKind, { kind: "working-tree" }, request);
        const baseRef = request.baseRef ?? (yield* defaultBaseRef(cwd));
        if (baseRef !== null) {
          yield* checkArgument("diffBranch", cwd, "base branch", baseRef);
          const target = { kind: "branch-range", baseRef } as const;
          return yield* readSource(cwd, sourceKind, target, request);
        }
        // As Git does without a base: the uncommitted changes.
        if (sources.includes("working-tree"))
          return yield* readSource(cwd, sourceKind, { kind: "working-tree" }, request);
        return yield* refuse(
          "diffBranch",
          cwd,
          `Choose a base branch: ${manifest.label} marks no branch as the default.`,
        );
      });
      return {
        cwd,
        generatedAt,
        sources: yield* Effect.forEach(kinds, read, { concurrency: "unbounded" }),
      };
    },
  );

  const getBranchCommits: VcsReviewOps["getBranchCommits"] = Effect.fn(
    "pluginReview.getBranchCommits",
  )(function* (request) {
    if (!sources.includes("commit")) return yield* unsupported(request.cwd, "commit");
    const baseRef = request.baseRef ?? (yield* defaultBaseRef(request.cwd));
    if (baseRef === null) return { commits: [], truncated: false };
    yield* checkArgument("listCommits", request.cwd, "base branch", baseRef);
    const { commits } = yield* input.listCommits(request.cwd, baseRef);
    return {
      commits: commits.slice(0, COMMIT_LIMIT).map((commit) => ({
        sha: commit.revision,
        subject: commit.subject.slice(0, SUBJECT_LIMIT),
        committedAt: commit.time,
      })),
      truncated: commits.length > COMMIT_LIMIT,
    };
  });

  const getDiffFileContents: VcsReviewOps["getDiffFileContents"] = Effect.fn(
    "pluginReview.getDiffFileContents",
  )(function* (request) {
    const { cwd } = request;
    // The branch view without a base shows the uncommitted changes, so it reads as that view.
    const baseRef =
      request.sourceKind === "branch-range"
        ? (request.baseRef ?? (yield* defaultBaseRef(cwd)))
        : null;
    const view =
      request.sourceKind === "branch-range" && baseRef === null
        ? "working-tree"
        : request.sourceKind;
    if (!expandable.includes(view))
      return yield* refuse(
        "readFile",
        cwd,
        `${manifest.label} cannot show the unchanged lines around a change here.`,
      );
    const text = (content: string, path: string) =>
      content.includes("\0")
        ? Effect.fail(refuse("readFile", cwd, `Cannot expand binary file '${path}'.`))
        : Effect.succeed(content);
    // `readFile` takes a path from the repository root, and a CLI could read a dash as an option.
    const atRevision = (revision: string, path: string) =>
      (path.startsWith("-") ||
      /^(?:[/\\]|[A-Za-z]:)/.test(path) ||
      path.split(/[/\\]/).some((part) => part === "..")
        ? Effect.fail(refuse("readFile", cwd, `Cannot read '${path}' at a revision.`))
        : checkArgument("readFile", cwd, "revision", revision)
      ).pipe(
        Effect.andThen(input.readFileAt(cwd, revision, path)),
        Effect.flatMap((content) => text(content, path)),
      );
    const oldAt = (revision: string) =>
      request.changeType === "new" ? Effect.succeed("") : atRevision(revision, request.oldPath);
    if (request.sourceKind === "commit") {
      if (request.headRef === null || request.baseRef === null)
        return yield* refuse("readFile", cwd, "Selected commit is no longer available.");
      const [oldContents, newContents] = yield* Effect.all(
        [
          oldAt(request.baseRef),
          request.changeType === "deleted"
            ? Effect.succeed("")
            : atRevision(request.headRef, request.newPath),
        ],
        { concurrency: 2 },
      );
      return { oldContents, newContents };
    }
    // As the views' own patches: from the checkout's revision, or where the branch left its base.
    let revision: string;
    if (baseRef === null) revision = yield* Cache.get(checkoutRevisions, cwd);
    else {
      yield* checkArgument("findMergeBase", cwd, "base branch", baseRef);
      revision = yield* Cache.get(mergeBases, mergeBaseKey(cwd, baseRef));
    }
    const [oldContents, newContents] = yield* Effect.all(
      [
        oldAt(revision),
        request.changeType === "deleted"
          ? Effect.succeed("")
          : input
              .readCheckoutFile(cwd, request.newPath)
              .pipe(Effect.flatMap((content) => text(content, request.newPath))),
      ],
      { concurrency: 2 },
    );
    return { oldContents, newContents };
  });

  return { getDiffPreview, getBranchCommits, getDiffFileContents } satisfies VcsReviewOps;
});

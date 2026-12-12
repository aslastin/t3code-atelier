// oxlint-disable effecttsgo/node-builtin-import -- A random name for the request's temporary file.
import * as NodeCrypto from "node:crypto";
import * as NodeOS from "node:os";

import {
  HostPluginCreateChangeRequestOutput,
  HostPluginFindByBranchOutput,
  HostPluginListChangeRequestsOutput,
  HostPluginListLabelsOutput,
  HostPluginListFiltersFile,
  HostPluginSearchContentsOutput,
  HostPluginSearchEntriesOutput,
  HostPluginListChecksOutput,
  HostPluginListCommentsOutput,
  SourceControlProviderError,
  SourceControlProviderKind,
  type ChangeRequest,
  type ChangeRequestChanges,
  type HostPluginAction,
  type HostPluginDefinitionData,
  type HostPluginListFilter,
  type PullRequestListRowField,
  type HostPluginManifest,
  type PullRequestInvolvement,
  type PullRequestListState,
  type HostPluginSearchTarget,
  type PullRequestMergeMethod,
  type VcsError,
} from "@t3tools/contracts";
import { removeAgentCredits } from "@t3tools/source-control-core/server/mergeMessage";
import { providerAuth } from "@t3tools/source-control-core/server/discovery";
import type { SourceControlDriverInstance } from "@t3tools/source-control-core/server/driver";
import * as SourceControlProvider from "@t3tools/source-control-core/server/SourceControlProvider";
import {
  compileRemoteMatch,
  definitionFromManifest,
  remoteMatchGroups,
  UNKNOWN_BASE_BRANCH,
} from "@t3tools/source-control-core/shared/hostPlugin";
import { summarizeChangedFiles } from "@t3tools/shared/changedFileKind";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Path from "effect/Path";

import { makePluginCommandRunner } from "./pluginCommandRunner.ts";
import { usesPlaceholder } from "./pluginManifest.ts";

// Atelier fork: a host plugin as a source control driver. It creates change requests, finds one
// by branch or by number, and may mark one ready or merge it; reading one inside the app is not a
// plugin command yet, so clients open its change requests in the browser.

type FoundChangeRequest = NonNullable<HostPluginFindByBranchOutput>;

/** A host's time as T3 Code stores times: a plugin may print any ISO 8601 offset or precision. */
const timeOf = (printed: string | null | undefined) =>
  printed == null ? undefined : DateTime.formatIso(DateTime.makeUnsafe(printed));

// A longer list is not counted: a lookup runs every minute, and its split is only a glance.
const MAX_COUNTED_FILES = 5_000;

function changesOf(files: FoundChangeRequest["files"]): ChangeRequestChanges | undefined {
  if (files === undefined || files.length > MAX_COUNTED_FILES) return undefined;
  return {
    changedFiles: files.length,
    additions: files.reduce((sum, file) => sum + file.additions, 0),
    deletions: files.reduce((sum, file) => sum + file.deletions, 0),
    breakdown: summarizeChangedFiles(files),
  };
}
// A host may not list a change request the moment it is created.
const CREATED_VISIBLE_FOR_MS = 2 * 60_000;
// A title is saved with its thread and sent to every client; a host's own limit is far below.
const MAX_TITLE_LENGTH = 512;
const titleOf = (printed: string | undefined) => {
  const title = printed?.trim() ?? "";
  return title.length <= MAX_TITLE_LENGTH
    ? title
    : `${title.slice(0, MAX_TITLE_LENGTH).replace(/[\uD800-\uDBFF]$/, "")}…`;
};

const encodeFiltersJson = Schema.encodeEffect(Schema.fromJsonString(HostPluginListFiltersFile));
const encodeFilters = (filters: HostPluginListFiltersFile) =>
  encodeFiltersJson(filters).pipe(Effect.orDie);

/** A row `listChangeRequests` printed, with the link T3 Code builds and its times normalized. */
export type ListedChangeRequest = HostPluginListChangeRequestsOutput["items"][number];

// An index answers in well under a second; a command still silent by now has hung.
const INDEX_TIMEOUT_MS = 15_000;
/** A published file is shown up to this size, as the largest file local text search reads. */
const HOST_FILE_MAX_BYTES = 1024 * 1024;

/** What `{requestFile}` holds for a search of the host's index. */
export interface HostIndexRequest {
  readonly repositoryRoot: string;
  /** The project's folder from the repository root, `""` at the root. */
  readonly projectPath: string;
  readonly query: string;
  readonly limit: number;
  /** Text options, for `searchContents`. */
  readonly caseSensitive?: boolean;
  readonly wholeWord?: boolean;
  readonly regex?: boolean;
}

const requestFileText = (request: HostIndexRequest) => JSON.stringify(request);

/** A host plugin's index: published files found without reading the checkout. */
export interface HostPluginIndex {
  readonly targets: ReadonlyArray<HostPluginSearchTarget>;
  /** The least time between two of its commands' starts, from `search.requestsPerSecond`. */
  readonly intervalMs: number;
  readonly searchEntries: (input: {
    readonly cwd: string;
    readonly context: SourceControlProvider.SourceControlProviderContext;
    readonly request: HostIndexRequest;
  }) => Effect.Effect<HostPluginSearchEntriesOutput, SourceControlProviderError>;
  readonly searchContents: (input: {
    readonly cwd: string;
    readonly context: SourceControlProvider.SourceControlProviderContext;
    readonly request: HostIndexRequest;
  }) => Effect.Effect<HostPluginSearchContentsOutput, SourceControlProviderError>;
  /** Null without `readFileAtRef`. `path` is from the repository root. */
  readonly readFile:
    | ((input: {
        readonly cwd: string;
        readonly context: SourceControlProvider.SourceControlProviderContext;
        readonly path: string;
        readonly ref: string;
      }) => Effect.Effect<
        { readonly contents: string; readonly truncated: boolean },
        SourceControlProviderError
      >)
    | null;
}

/** A host plugin's driver, with what only a plugin host can do. */
export interface HostPluginDriverInstance extends SourceControlDriverInstance {
  /**
   * Null without `findByNumber`. The answer's `headRefName` is the `head` the host printed, or
   * unknown without it. `titled` is false when the host printed no title and `title` is a
   * placeholder.
   */
  readonly findByNumber:
    | ((input: {
        readonly cwd: string;
        readonly context: SourceControlProvider.SourceControlProviderContext;
        readonly number: number;
      }) => Effect.Effect<
        (ChangeRequest & { readonly titled: boolean }) | null,
        SourceControlProviderError
      >)
    | null;
  /** Null without `listChecks`. */
  readonly listChecks:
    | ((input: {
        readonly cwd: string;
        readonly context: SourceControlProvider.SourceControlProviderContext;
        readonly number: number;
      }) => Effect.Effect<HostPluginListChecksOutput, SourceControlProviderError>)
    | null;
  /** Null without `listComments`. */
  readonly listComments:
    | ((input: {
        readonly cwd: string;
        readonly context: SourceControlProvider.SourceControlProviderContext;
        readonly number: number;
      }) => Effect.Effect<HostPluginListCommentsOutput, SourceControlProviderError>)
    | null;
  /** The actions its commands turn on, which `runAction` takes. */
  readonly actions: ReadonlyArray<HostPluginAction>;
  readonly mergeMethods: ReadonlyArray<PullRequestMergeMethod>;
  readonly runAction: (input: {
    readonly cwd: string;
    readonly context: SourceControlProvider.SourceControlProviderContext;
    readonly number: number;
    readonly action: HostPluginAction;
    readonly method?: PullRequestMergeMethod | undefined;
    /** The head the last read printed, for a merge command that takes `{headSha}`. */
    readonly headSha?: string | undefined;
  }) => Effect.Effect<void, SourceControlProviderError>;
  /** Null without `listChangeRequests`. `next` is null on the last page. */
  readonly listChangeRequests:
    | ((input: {
        readonly cwd: string;
        readonly context: SourceControlProvider.SourceControlProviderContext;
        readonly state: PullRequestListState;
        readonly involvement: PullRequestInvolvement;
        readonly limit: number;
        readonly filters: HostPluginListFiltersFile;
        readonly cursor: string | undefined;
        /** The project's folder within the repository, `""` at its root. */
        readonly path: string | undefined;
      }) => Effect.Effect<
        { readonly items: ReadonlyArray<ListedChangeRequest>; readonly next: string | null },
        SourceControlProviderError
      >)
    | null;
  /** The filters `listChangeRequests` applies itself, and whether it searches. */
  readonly listFilters: ReadonlyArray<HostPluginListFilter>;
  readonly listSearch: boolean;
  /** The row fields `listChangeRequests` prints; T3 Code takes the others as unknown. */
  readonly listReports: ReadonlyArray<PullRequestListRowField>;
  /** `listChangeRequests` takes `{path}`: it lists one folder's change requests. */
  readonly listsByPath: boolean;
  /** Null without `listLabels`. */
  readonly listLabels:
    | ((input: {
        readonly cwd: string;
        readonly context: SourceControlProvider.SourceControlProviderContext;
        readonly query: string;
        readonly limit: number;
      }) => Effect.Effect<HostPluginListLabelsOutput["labels"], SourceControlProviderError>)
    | null;
  /** Null when the manifest has neither search command. */
  readonly index: HostPluginIndex | null;
}

export interface ManifestSourceControlDriverInput {
  readonly directory: string;
  readonly manifest: HostPluginManifest;
  /** The manifest as clients get it, which the host's links are built from. */
  readonly data: HostPluginDefinitionData;
  readonly reportError: (operation: string, message: string) => Effect.Effect<void>;
  /** Whether "Remove agent credits when merging" is on for the project at `cwd`. */
  readonly removesAgentCredits?: (cwd: string) => Effect.Effect<boolean>;
}

interface CreatedChangeRequest {
  readonly number: number;
  readonly url: string;
  readonly title: string;
  readonly base: string;
  readonly atMs: number;
  /** The host has answered with this one since: it has caught up, and its answers stand. */
  readonly seen?: boolean;
}

export const makeManifestSourceControlDriver = Effect.fn("ManifestSourceControlDriver.make")(
  function* (input: ManifestSourceControlDriverInput) {
    const { manifest } = input;
    const kind = SourceControlProviderKind.make(manifest.id);
    const runner = yield* makePluginCommandRunner(input);
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const pattern = compileRemoteMatch(manifest.remotes.match);
    const commands = manifest.commands ?? {};
    const shortLabel = manifest.changeRequest?.shortLabel ?? "PR";
    // Keyed by remote and branch, so every checkout of the repository sees what one created.
    const created = new Map<string, CreatedChangeRequest>();

    type Context = SourceControlProvider.SourceControlProviderContext | undefined;
    const branchKey = (cwd: string, context: Context, branch: string) =>
      `${context?.remoteUrl ?? cwd}\0${branch}`;
    const groupsOf = (context: Context) =>
      (context === undefined ? null : remoteMatchGroups(pattern, context.remoteUrl)) ?? {};
    const definition = definitionFromManifest(input.data);
    /**
     * A change request's link, built from the manifest's `webUrl` and template and the remote's
     * `repository` group: never taken from the remote's own address or from what a command
     * printed.
     */
    const linkOf = (number: number, context: Context): string | null =>
      definition.changeRequestUrl({
        host: "",
        repository: groupsOf(context).repository ?? "",
        number,
      });
    const noLink = (operation: string, cwd: string) =>
      new SourceControlProviderError({
        provider: kind,
        operation,
        cwd,
        detail: `The ${manifest.label} plugin's link needs a repository this folder's remote does not name.`,
      });

    /** The number a reference names: digits, or a link to this repository's change request. */
    const numberOf = (reference: string, context: Context): number | null => {
      const trimmed = reference.trim().replace(/^#/, "");
      if (/^\d+$/.test(trimmed)) return Number(trimmed);
      const link = URL.canParse(trimmed)
        ? definition.parseChangeRequestUrl(new URL(trimmed))
        : null;
      // The link must name the repository this folder's remote does, as its own link would.
      const own = link === null ? null : linkOf(link.number, context);
      return link !== null &&
        own !== null &&
        definition.parseChangeRequestUrl(new URL(own))?.repository === link.repository
        ? link.number
        : null;
    };

    const changeRequestOf = (
      found: FoundChangeRequest,
      url: string,
      head: string,
      remembered: CreatedChangeRequest | undefined,
    ): ChangeRequest => ({
      provider: kind,
      number: found.number,
      title:
        titleOf(found.title) ||
        (remembered?.number === found.number ? remembered.title : "") ||
        `${shortLabel} #${found.number}`,
      url,
      baseRefName:
        found.base ?? (remembered?.number === found.number ? remembered.base : UNKNOWN_BASE_BRANCH),
      headRefName: head,
      state: found.state,
      updatedAt:
        found.updatedAt == null ? Option.none() : Option.some(DateTime.makeUnsafe(found.updatedAt)),
      changes: changesOf(found.files),
      ...(found.mergedAt == null ? {} : { mergedAt: timeOf(found.mergedAt) }),
      ...(found.closedAt == null ? {} : { closedAt: timeOf(found.closedAt) }),
      ...(found.draft === undefined ? {} : { isDraft: found.draft }),
      ...(found.mergeable === undefined ? {} : { mergeable: found.mergeable }),
      ...(found.mergeable === false && found.mergeBlockedReason?.trim()
        ? { mergeBlockedReason: found.mergeBlockedReason.trim() }
        : {}),
      ...(found.headSha === undefined ? {} : { headSha: found.headSha }),
      ...(found.state === "open" && found.conflicting !== undefined
        ? { conflicting: found.conflicting }
        : {}),
    });

    const failed =
      (operation: string, cwd: string) =>
      (cause: VcsError): SourceControlProviderError =>
        new SourceControlProviderError({
          provider: kind,
          operation,
          cwd,
          // A failed command's reason is its last stderr line, as the plugin guide promises; the
          // script path and exit code stay in the cause.
          detail:
            cause._tag === "VcsUnsupportedOperationError" || cause._tag === "VcsProcessExitError"
              ? cause.detail
              : cause.message,
          cause,
        });
    const failedBody = (cwd: string) => (cause: unknown) =>
      new SourceControlProviderError({
        provider: kind,
        operation: "createChangeRequest",
        cwd,
        detail: "Could not remove agent credits from the change request's body.",
        cause,
      });
    const unsupported = (operation: string, cwd: string) =>
      new SourceControlProviderError({
        provider: kind,
        operation,
        cwd,
        detail: `${manifest.label} does not offer this through its plugin.`,
      });

    const listChangeRequests: SourceControlProvider.SourceControlProvider["Service"]["listChangeRequests"] =
      Effect.fn("ManifestSourceControlDriver.listChangeRequests")(function* (request) {
        const branch = SourceControlProvider.sourceBranch(request);
        const key = branchKey(request.cwd, request.context, branch);
        const remembered = created.get(key);
        const now = yield* Clock.currentTimeMillis;
        if (remembered !== undefined && now - remembered.atMs > CREATED_VISIBLE_FOR_MS)
          created.delete(key);
        const fresh = remembered !== undefined && now - remembered.atMs <= CREATED_VISIBLE_FOR_MS;
        // Without the command, or while it fails, the host still knows what it just created.
        let unanswered = !runner.has("findByBranch");
        const printed = runner.has("findByBranch")
          ? yield* runner
              .runJson("findByBranch", HostPluginFindByBranchOutput, {
                cwd: request.cwd,
                values: { ...groupsOf(request.context), remoteBranch: branch },
              })
              .pipe(
                Effect.mapError(failed("listChangeRequests", request.cwd)),
                Effect.catchIf(
                  () => fresh,
                  () =>
                    Effect.sync(() => {
                      unanswered = true;
                      return null;
                    }),
                ),
              )
          : null;
        // Once the host answers with the created one it has caught up: merged or closed, the
        // create is forgotten; open, any later answer naming another one is the host's own.
        if (printed !== null && fresh && printed.number === remembered.number) {
          if (printed.state !== "open") created.delete(key);
          else if (remembered.seen !== true) created.set(key, { ...remembered, seen: true });
        } else if (fresh && remembered.seen === true && !unanswered) {
          // It answered with none or with another one: the created one is no longer the
          // branch's, and a lookup that fails next must not bring it back.
          created.delete(key);
        }
        // The branch had no open change request when this one was created, so a host answering
        // with another number before it has shown this one has not caught up: what the create
        // printed stands meanwhile.
        const found =
          printed !== null &&
          fresh &&
          remembered.seen !== true &&
          printed.number !== remembered.number
            ? null
            : printed;
        const url = found === null ? null : linkOf(found.number, request.context);
        if (found !== null && url === null) return yield* noLink("findByBranch", request.cwd);
        const changeRequest: ChangeRequest | null =
          found !== null && url !== null
            ? changeRequestOf(found, url, branch, remembered)
            : // A host that has shown the created one and now names none says it is gone.
              fresh && (unanswered || remembered.seen !== true)
              ? {
                  provider: kind,
                  number: remembered.number,
                  title: remembered.title,
                  url: remembered.url,
                  baseRefName: remembered.base,
                  headRefName: branch,
                  state: "open",
                  updatedAt: Option.none(),
                }
              : null;
        return changeRequest !== null &&
          (request.state === "all" || request.state === changeRequest.state)
          ? [changeRequest]
          : [];
      });

    const findByNumber: HostPluginDriverInstance["findByNumber"] = runner.has("findByNumber")
      ? Effect.fn("ManifestSourceControlDriver.findByNumber")(function* (request) {
          const found = yield* runner
            .runJson("findByNumber", HostPluginFindByBranchOutput, {
              cwd: request.cwd,
              values: { ...groupsOf(request.context), number: String(request.number) },
            })
            .pipe(Effect.mapError(failed("findByNumber", request.cwd)));
          if (found === null) return null;
          // Another number is another change request, whatever the host meant by it.
          if (found.number !== request.number)
            return yield* new SourceControlProviderError({
              provider: kind,
              operation: "findByNumber",
              cwd: request.cwd,
              detail: `The ${manifest.label} plugin answered for ${shortLabel} #${found.number} when asked for #${request.number}.`,
            });
          const url = linkOf(found.number, request.context);
          if (url === null) return yield* noLink("findByNumber", request.cwd);
          return {
            ...changeRequestOf(found, url, found.head ?? UNKNOWN_BASE_BRANCH, undefined),
            titled: titleOf(found.title) !== "",
          };
        })
      : null;
    // Checking a change request out takes it by number, `#number` or link, and fetches its head.
    const readChangeRequest = (
      read: NonNullable<HostPluginDriverInstance["findByNumber"]>,
    ): SourceControlProvider.SourceControlProvider["Service"]["getChangeRequest"] =>
      Effect.fn("ManifestSourceControlDriver.getChangeRequest")(function* (request) {
        const operation = "getChangeRequest";
        const asked = numberOf(request.reference, request.context);
        if (asked === null)
          return yield* new SourceControlProviderError({
            provider: kind,
            operation,
            cwd: request.cwd,
            detail: `${request.reference} is not a ${manifest.label} ${shortLabel} of this repository.`,
          });
        if (request.context === undefined) return yield* noLink(operation, request.cwd);
        const found = yield* read({
          cwd: request.cwd,
          context: request.context,
          number: asked,
        });
        if (found === null)
          return yield* new SourceControlProviderError({
            provider: kind,
            operation,
            cwd: request.cwd,
            detail: `${manifest.label} has no ${shortLabel} #${asked}.`,
          });
        if (found.headRefName === UNKNOWN_BASE_BRANCH)
          return yield* new SourceControlProviderError({
            provider: kind,
            operation,
            cwd: request.cwd,
            detail: `The ${manifest.label} plugin's findByNumber printed no head, the branch to check out.`,
          });
        // The host prints a branch name and no repository: the branch is the repository's own.
        const { titled: _titled, ...changeRequest } = found;
        return { ...changeRequest, isCrossRepository: false };
      });

    const sourceControl = SourceControlProvider.SourceControlProvider.of({
      kind,
      createsDraftChangeRequests: usesPlaceholder(commands.createChangeRequest, "draft"),
      // `findByBranch` takes a branch name and no owner, so the bare name is asked once. The
      // answer names no owner either: Git does not take it for a fork's branch of that name.
      headBranchProbe: ({ headSelectors }) => ({
        headSelectors: [
          ...new Set(
            headSelectors.map((headSelector) =>
              SourceControlProvider.sourceBranch({ headSelector }),
            ),
          ),
        ].slice(0, 1),
        // Above the one answer a lookup gives, so it never reads as a full page.
        limit: 2,
      }),
      listChangeRequests,
      getChangeRequest:
        findByNumber === null
          ? (request) => unsupported("getChangeRequest", request.cwd)
          : readChangeRequest(findByNumber),
      createChangeRequest: Effect.fn("ManifestSourceControlDriver.createChangeRequest")(
        function* (request) {
          const operation = "createChangeRequest";
          if (!runner.has("createChangeRequest"))
            return yield* new SourceControlProviderError({
              provider: kind,
              operation,
              cwd: request.cwd,
              detail: `The ${manifest.label} plugin has no createChangeRequest command.`,
            });
          if (request.draft === true && !usesPlaceholder(commands.createChangeRequest, "draft"))
            return yield* new SourceControlProviderError({
              provider: kind,
              operation,
              cwd: request.cwd,
              detail: `The ${manifest.label} plugin cannot open a draft.`,
            });
          // The command takes a branch name and no owner: a fork's branch would open the change
          // request of the repository's own branch of that name.
          if (SourceControlProvider.sourceControlRefFromInput(request)?.owner !== undefined)
            return yield* new SourceControlProviderError({
              provider: kind,
              operation,
              cwd: request.cwd,
              detail: `The ${manifest.label} plugin cannot open a change request from a fork's branch.`,
            });
          // Checked before the command runs: a change request without a link would be reported
          // as a failure and opened again on the next try.
          if (linkOf(1, request.context) === null) return yield* noLink(operation, request.cwd);
          const branch = SourceControlProvider.sourceBranch(request);
          // The host writes its merge commit from this text, so the credits go before anyone
          // can see them. The file is T3 Code's own and removed after the create.
          if (
            manifest.merge?.messageFromBody === true &&
            input.removesAgentCredits !== undefined &&
            (yield* input.removesAgentCredits(request.cwd))
          ) {
            const body = yield* fileSystem
              .readFileString(request.bodyFile)
              .pipe(Effect.mapError(failedBody(request.cwd)));
            const cleaned = removeAgentCredits(body);
            if (cleaned !== body)
              yield* fileSystem
                .writeFileString(request.bodyFile, cleaned)
                .pipe(Effect.mapError(failedBody(request.cwd)));
          }
          // Network work: no deadline, as a host's own CLI has none.
          const out = yield* runner
            .runJson("createChangeRequest", HostPluginCreateChangeRequestOutput, {
              cwd: request.cwd,
              values: {
                ...groupsOf(request.context),
                remoteBranch: branch,
                base: request.baseRefName,
                title: request.title,
                bodyFile: request.bodyFile,
                draft: request.draft === true ? "true" : "false",
              },
              timeoutMs: null,
            })
            .pipe(Effect.mapError(failed(operation, request.cwd)));
          const url = linkOf(out.number, request.context);
          if (url === null) return yield* noLink(operation, request.cwd);
          created.set(branchKey(request.cwd, request.context, branch), {
            number: out.number,
            url,
            title: titleOf(request.title) || `${shortLabel} #${out.number}`,
            base: request.baseRefName,
            atMs: yield* Clock.currentTimeMillis,
          });
        },
      ),
      getRepositoryCloneUrls: (request) => unsupported("getRepositoryCloneUrls", request.cwd),
      createRepository: (request) => unsupported("createRepository", request.cwd),
      // T3 Code asks the VCS for the default branch when the host does not name one.
      getDefaultBranch: Effect.fnUntraced(function* () {
        return yield* Effect.succeed(null);
      }),
      checkoutChangeRequest: (request) => unsupported("checkoutChangeRequest", request.cwd),
    });

    const listChecks: HostPluginDriverInstance["listChecks"] = runner.has("listChecks")
      ? Effect.fn("ManifestSourceControlDriver.listChecks")((request) =>
          runner
            .runJson("listChecks", HostPluginListChecksOutput, {
              cwd: request.cwd,
              values: { ...groupsOf(request.context), number: String(request.number) },
            })
            .pipe(Effect.mapError(failed("listChecks", request.cwd))),
        )
      : null;

    const listComments: HostPluginDriverInstance["listComments"] = runner.has("listComments")
      ? Effect.fn("ManifestSourceControlDriver.listComments")((request) =>
          runner
            .runJson("listComments", HostPluginListCommentsOutput, {
              cwd: request.cwd,
              values: { ...groupsOf(request.context), number: String(request.number) },
            })
            .pipe(Effect.mapError(failed("listComments", request.cwd))),
        )
      : null;

    const actions: ReadonlyArray<HostPluginAction> = [
      ...(runner.has("markReady") ? (["ready"] as const) : []),
      ...(runner.has("mergeChangeRequest") && manifest.merge !== undefined
        ? (["merge"] as const)
        : []),
    ];
    const mergeMethods = actions.includes("merge") ? (manifest.merge?.methods ?? []) : [];
    const runAction: HostPluginDriverInstance["runAction"] = Effect.fn(
      "ManifestSourceControlDriver.runAction",
    )(function* (request) {
      const command = request.action === "ready" ? "markReady" : "mergeChangeRequest";
      if (!actions.includes(request.action)) return yield* unsupported(command, request.cwd);
      const method = request.method ?? mergeMethods[0];
      if (request.action === "merge" && (method === undefined || !mergeMethods.includes(method)))
        return yield* new SourceControlProviderError({
          provider: kind,
          operation: command,
          cwd: request.cwd,
          detail: `${manifest.label} cannot merge with the ${method} method.`,
        });
      // Network work: no deadline, as a host's own CLI has none.
      yield* runner
        .run(command, {
          cwd: request.cwd,
          values: {
            ...groupsOf(request.context),
            number: String(request.number),
            ...(method === undefined ? {} : { method }),
            ...(request.headSha === undefined ? {} : { headSha: request.headSha }),
          },
          timeoutMs: null,
        })
        .pipe(Effect.mapError(failed(command, request.cwd)));
    });

    const listCommand = commands.listChangeRequests;
    const listPage: HostPluginDriverInstance["listChangeRequests"] =
      listCommand === undefined
        ? null
        : Effect.fn("ManifestSourceControlDriver.listChangeRequests")(function* (request) {
            const operation = "listChangeRequests";
            const values = {
              ...groupsOf(request.context),
              state: request.state,
              involvement: request.involvement,
              limit: String(request.limit),
              cursor: request.cursor ?? "",
              path: request.path ?? "",
            };
            const list = (filtersFile: string | undefined) =>
              runner
                .runJson(operation, HostPluginListChangeRequestsOutput, {
                  cwd: request.cwd,
                  values: { ...values, filtersFile },
                })
                .pipe(Effect.mapError(failed(operation, request.cwd)));
            const out = usesPlaceholder(listCommand, "filtersFile")
              ? yield* Effect.scoped(
                  Effect.gen(function* () {
                    const file = yield* fileSystem.makeTempFileScoped({
                      prefix: "t3-plugin-filters-",
                      suffix: ".json",
                    });
                    yield* fileSystem.writeFileString(file, yield* encodeFilters(request.filters));
                    return yield* list(file);
                  }).pipe(
                    Effect.catchTags({
                      PlatformError: (cause) =>
                        new SourceControlProviderError({
                          provider: kind,
                          operation,
                          cwd: request.cwd,
                          detail: "Could not write the filters file.",
                          cause,
                        }),
                    }),
                  ),
                )
              : yield* list(undefined);
            const items: Array<ListedChangeRequest> = [];
            for (const row of out.items) {
              const url = linkOf(row.number, request.context);
              if (url === null) return yield* noLink(operation, request.cwd);
              items.push({
                ...row,
                url,
                title: titleOf(row.title) || `${shortLabel} #${row.number}`,
                updatedAt: timeOf(row.updatedAt)!,
                ...(row.createdAt === undefined ? {} : { createdAt: timeOf(row.createdAt)! }),
              });
            }
            // A command that takes no {cursor} cannot be asked for the page after.
            const next = usesPlaceholder(listCommand, "cursor") ? (out.next ?? null) : null;
            return { items, next };
          });

    const labelsCommand = commands.listLabels;
    const listLabels: HostPluginDriverInstance["listLabels"] =
      labelsCommand === undefined
        ? null
        : Effect.fn("ManifestSourceControlDriver.listLabels")(function* (request) {
            const operation = "listLabels";
            const out = yield* runner
              .runJson(operation, HostPluginListLabelsOutput, {
                cwd: request.cwd,
                values: {
                  ...groupsOf(request.context),
                  query: request.query,
                  limit: String(request.limit),
                },
              })
              .pipe(Effect.mapError(failed(operation, request.cwd)));
            return out.labels;
          });

    // The request reaches the command as a file: a query is free text, and never an argument.
    const withRequestFile = <A, E>(
      request: HostIndexRequest,
      use: (requestFile: string) => Effect.Effect<A, E>,
    ) =>
      Effect.acquireUseRelease(
        Effect.gen(function* () {
          const file = path.join(NodeOS.tmpdir(), `t3-plugin-${NodeCrypto.randomUUID()}.json`);
          // The query is the user's text: no other account on the machine reads it.
          yield* fileSystem
            .writeFileString(file, requestFileText(request), { mode: 0o600, flag: "wx" })
            .pipe(Effect.orDie);
          return file;
        }),
        use,
        (file) => fileSystem.remove(file, { force: true }).pipe(Effect.ignore),
      );
    const targets: ReadonlyArray<HostPluginSearchTarget> = [
      ...(runner.has("searchEntries") ? (["entries"] as const) : []),
      ...(runner.has("searchContents") ? (["contents"] as const) : []),
    ];
    const index: HostPluginIndex | null =
      targets.length === 0
        ? null
        : {
            targets,
            intervalMs:
              manifest.search?.requestsPerSecond === undefined
                ? 0
                : Math.ceil(1_000 / manifest.search.requestsPerSecond),
            // A host that is down fails every keystroke's search: shown beside the results,
            // not as the plugin's last error in Settings.
            searchEntries: Effect.fn("ManifestSourceControlDriver.searchEntries")(
              function* (request) {
                return yield* withRequestFile(request.request, (requestFile) =>
                  runner.runJson("searchEntries", HostPluginSearchEntriesOutput, {
                    cwd: request.cwd,
                    values: { ...groupsOf(request.context), requestFile },
                    timeoutMs: INDEX_TIMEOUT_MS,
                    reportFailures: false,
                  }),
                ).pipe(Effect.mapError(failed("searchEntries", request.cwd)));
              },
            ),
            searchContents: Effect.fn("ManifestSourceControlDriver.searchContents")(
              function* (request) {
                return yield* withRequestFile(request.request, (requestFile) =>
                  runner.runJson("searchContents", HostPluginSearchContentsOutput, {
                    cwd: request.cwd,
                    values: { ...groupsOf(request.context), requestFile },
                    timeoutMs: INDEX_TIMEOUT_MS,
                    // Up to 500 lines of 512 characters, and their paths.
                    maxOutputBytes: 4 * 1024 * 1024,
                    reportFailures: false,
                  }),
                ).pipe(Effect.mapError(failed("searchContents", request.cwd)));
              },
            ),
            readFile: runner.has("readFileAtRef")
              ? Effect.fn("ManifestSourceControlDriver.readFileAtRef")(function* (request) {
                  const output = yield* runner
                    .run("readFileAtRef", {
                      cwd: request.cwd,
                      values: {
                        ...groupsOf(request.context),
                        path: request.path,
                        ref: request.ref,
                      },
                      maxOutputBytes: HOST_FILE_MAX_BYTES,
                      // Has a larger file cut at the limit instead of failing the read.
                      onStdoutChunk: () => undefined,
                      reportFailures: false,
                    })
                    .pipe(Effect.mapError(failed("readFileAtRef", request.cwd)));
                  if (output.stdout.includes("\0"))
                    return yield* new SourceControlProviderError({
                      provider: kind,
                      operation: "readFileAtRef",
                      cwd: request.cwd,
                      detail: `${request.path} is not a text file.`,
                    });
                  return { contents: output.stdout, truncated: output.stdoutTruncated };
                })
              : null,
          };

    return {
      sourceControl,
      findByNumber,
      listChecks,
      listComments,
      actions,
      mergeMethods,
      runAction,
      listChangeRequests: listPage,
      listFilters: listCommand === undefined ? [] : (manifest.list?.filters ?? []),
      listSearch: listCommand !== undefined && manifest.list?.search === true,
      listReports: listCommand === undefined ? [] : (manifest.list?.reports ?? []),
      listsByPath: listCommand !== undefined && usesPlaceholder(listCommand, "path"),
      listLabels,
      index,
      discovery: {
        type: "api",
        kind,
        label: manifest.label,
        installHint: `Import the ${manifest.label} plugin again.`,
        probeAuth: Effect.succeed(providerAuth({ status: "unknown" })),
      },
      pullRequests: null,
    } satisfies HostPluginDriverInstance;
  },
);

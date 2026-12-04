import {
  resolvePullRequestAuthorFilter,
  type ChangeRequest,
  type HostPluginListChecksOutput,
  type PullRequestCapabilities,
  type PullRequestComment,
  type PullRequestListRowField,
  type PullRequestMergeCapabilities,
  type PullRequestViewerPermissions,
  type SourceControlProviderError,
  type SourceControlProviderKind,
} from "@t3tools/contracts";
import {
  PullRequestProviderError,
  type ProviderChangeRequest,
  type ProviderChangeRequestDetail,
  type ProviderChangeRequestSummary,
  type PullRequestProviderApi,
} from "@t3tools/source-control-core/server/PullRequestProvider";
import type * as SourceControlProvider from "@t3tools/source-control-core/server/SourceControlProvider";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import type {
  HostPluginDriverInstance,
  ListedChangeRequest,
} from "./ManifestSourceControlDriver.ts";

const LABEL_SEARCH_LIMIT = 100;

// As `PullRequestService.isHeadSha`: an abbreviated head of seven or more hex digits matches.

const sameHead = (head: string | undefined, expected: string) => {
  if (head === undefined) return false;
  const wanted = expected.toLowerCase();
  return /^[0-9a-f]{7,}$/.test(wanted) ? head.toLowerCase().startsWith(wanted) : head === expected;
};

const listedOf = (
  row: ListedChangeRequest,
  viewer: string,
  /** Listed as waiting for the account's review, whatever the row says. */
  reviewing: boolean,
  /** Listed under a draft filter the command applied, which settles what the row leaves out. */
  draftFilter: "only" | "hide" | undefined,
  /** What the plugin does not say it reports; rows printing it anyway stay unknown. */
  unreported: ReadonlyArray<PullRequestListRowField>,
): ProviderChangeRequest => ({
  number: row.number,
  title: row.title,
  url: row.url,
  author: {
    login: row.author.login,
    name: row.author.name ?? null,
    avatarUrl: row.author.avatarUrl ?? null,
  },
  headBranch: row.head,
  baseBranch: row.base,
  state: row.state,
  isDraft: row.draft ?? draftFilter === "only",
  mergeability: "unknown",
  additions: 0,
  deletions: 0,
  createdAt: row.createdAt ?? row.updatedAt,
  updatedAt: row.updatedAt,
  reviewRequestLogins: reviewing || row.reviewRequested === true ? [viewer] : [],
  labels: (row.labels ?? []).map((label) => ({ name: label.name, color: label.color ?? null })),
  ...(row.review === undefined || unreported.includes("review")
    ? {}
    : { reviewDecision: row.review === "none" ? null : row.review }),
  ...(row.checks === undefined || unreported.includes("checks") ? {} : { checksState: row.checks }),
});

/**
 * Atelier fork: a host plugin's change requests behind the interface built-in hosts serve pull
 * requests through. It reads one by number, for agents too, runs the actions its commands turn
 * on, and lists them when the plugin has `listChangeRequests`. Reading one in the app is not a
 * plugin command yet, so everything else answers that the host does not offer it.
 */
export function makePluginPullRequestProvider(input: {
  readonly kind: SourceControlProviderKind;
  readonly label: string;
  readonly instance: HostPluginDriverInstance;
  /** The folder's remote, when the folder's host is this plugin. */
  readonly resolveContext: (
    cwd: string,
    /** Reads the remotes again; a list, read again and again, takes the last answer. */
    options?: { readonly refresh: boolean },
  ) => Effect.Effect<SourceControlProvider.SourceControlProviderContext | null>;
  /** The account the plugin's `check` last reported, whose own comments are no news. */
  readonly account: () => string | null;
}): PullRequestProviderApi {
  const { kind, label, instance } = input;
  const capabilities: PullRequestCapabilities = {
    diff: false,
    comment: false,
    actions: [...instance.actions],
    mergeMethods: [...instance.mergeMethods],
    search: instance.listSearch,
    review: { inlineComment: false, reply: false, resolve: false, verdicts: [] },
    reviewers: { request: false, listCandidates: false },
  };
  // The host refuses what the account may not do; T3 Code cannot ask it beforehand.
  const viewerPermissions: PullRequestViewerPermissions = {
    actions: capabilities.actions,
    comment: false,
    resolve: false,
    verdicts: [],
    requestReviewers: false,
  };

  const failure = (
    operation: string,
    detail: string,
    reason: PullRequestProviderError["reason"] = "failed",
  ) => new PullRequestProviderError({ provider: kind, operation, reason, detail });
  const unsupported = (operation: string) => () =>
    Effect.fail(failure(operation, `${label} does not offer this through its plugin.`));
  const fromPlugin = (operation: string) => (cause: SourceControlProviderError) =>
    new PullRequestProviderError({
      provider: kind,
      operation,
      reason: "failed",
      detail: cause.detail,
      cause,
    });

  const read = Effect.fn("PluginPullRequestProvider.read")(function* (
    operation: string,
    ref: { readonly cwd: string; readonly repository: string; readonly number: number },
  ) {
    const findByNumber = instance.findByNumber;
    if (findByNumber === null)
      return yield* failure(operation, `The ${label} plugin has no findByNumber command.`);
    const context = yield* input.resolveContext(ref.cwd);
    if (context === null)
      return yield* failure(operation, `This folder's repository is not on ${label}.`);
    const found = yield* findByNumber({ cwd: ref.cwd, context, number: ref.number }).pipe(
      Effect.mapError(fromPlugin(operation)),
    );
    if (found === null)
      return yield* failure(
        operation,
        `${label} has no change request #${ref.number}.`,
        "not-found",
      );
    // The checkout that routed the request may be another repository on the host, where the
    // same number is another change request. Reading again cannot help, so it counts as missing.
    const asked = ref.repository.trim().toLowerCase();
    const answered = sourceControlDefinitions
      .parseChangeRequestUrl(found.url)
      ?.link.repository.toLowerCase();
    if (answered !== asked)
      return yield* failure(
        operation,
        `#${ref.number} in this checkout is ${answered ?? "another repository"}'s, not ${ref.repository}'s. Open the project of ${ref.repository}.`,
        "not-found",
      );
    return { found, context };
  });

  const summaryOf = (found: ChangeRequest, nowIso: string): ProviderChangeRequestSummary => ({
    number: found.number,
    title: found.title,
    url: found.url,
    headBranch: found.headRefName,
    baseBranch: found.baseRefName,
    state: found.state,
    isDraft: found.isDraft === true,
    closedAt: found.closedAt ?? null,
    mergedAt: found.mergedAt ?? null,
    updatedAt: Option.match(found.updatedAt, {
      onNone: () => nowIso,
      onSome: DateTime.formatIso,
    }),
    mergeability:
      found.conflicting === true
        ? "conflicting"
        : found.mergeable === true
          ? "mergeable"
          : "unknown",
    ...(found.changes === undefined
      ? {}
      : {
          additions: found.changes.additions,
          deletions: found.changes.deletions,
          changedFiles: found.changes.changedFiles,
        }),
    ...(found.headSha === undefined ? {} : { headSha: found.headSha }),
  });

  const detailOf = (
    found: ChangeRequest,
    nowIso: string,
    checks: HostPluginListChecksOutput | string | null,
  ): ProviderChangeRequestDetail => {
    const summary = summaryOf(found, nowIso);
    const mergeable = found.state === "open" && found.isDraft !== true && found.mergeable === true;
    const mergeCapabilities: PullRequestMergeCapabilities = {
      merge: mergeable && capabilities.mergeMethods.includes("merge"),
      squash: mergeable && capabilities.mergeMethods.includes("squash"),
      rebase: mergeable && capabilities.mergeMethods.includes("rebase"),
      "fast-forward": mergeable && capabilities.mergeMethods.includes("fast-forward"),
    };
    return {
      number: summary.number,
      title: summary.title,
      url: summary.url,
      author: null,
      headBranch: summary.headBranch,
      baseBranch: summary.baseBranch,
      state: summary.state,
      isDraft: summary.isDraft === true,
      mergeability: summary.mergeability ?? "unknown",
      additions: summary.additions ?? 0,
      deletions: summary.deletions ?? 0,
      createdAt: summary.updatedAt,
      updatedAt: summary.updatedAt,
      reviewRequestLogins: [],
      labels: [],
      headSha: found.headSha ?? null,
      body: "",
      changedFiles: summary.changedFiles ?? 0,
      mergedAt: found.mergedAt ?? null,
      closedAt: found.closedAt ?? null,
      reviewers: [],
      checks:
        checks === null || typeof checks === "string"
          ? // Not read through the plugin: a placeholder keeps an agent from taking none for passing.
            [
              {
                name: `${label} checks`,
                status: "neutral",
                description:
                  typeof checks === "string"
                    ? checks
                    : (found.mergeBlockedReason ??
                      `${label} does not list its checks through the plugin.`),
                url: null,
                placeholder: true,
                neverListed: true,
              },
            ]
          : checks.map((check) => ({
              name: check.name,
              status: check.status,
              description: check.description ?? null,
              url: check.url ?? null,
              ...(check.required === undefined ? {} : { required: check.required }),
            })),
      mergeCapabilities,
      viewerPermissions,
    };
  };

  const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));

  const listChangeRequests = instance.listChangeRequests;
  const listLabels = instance.listLabels;
  // A field the host filters by itself is answered there, even when its rows leave it out.
  const unreported = (["review", "checks"] as const).filter(
    (field) => !instance.listReports.includes(field) && !instance.listFilters.includes(field),
  );

  return {
    kind,
    capabilities,
    hostPlugin: {
      reads: instance.findByNumber !== null,
      lists: listChangeRequests !== null,
      appliesFilters: instance.listFilters,
      listsByPath: instance.listsByPath,
      unreported,
    },
    unavailableRequirement: {
      missing: `The ${label} plugin's check reports no account, which its pull request list needs.`,
      unauthenticated: `The ${label} plugin's check reports no account, which its pull request list needs.`,
    },
    getViewer: () => {
      const account = input.account();
      return account === null
        ? Effect.fail(
            failure(
              "getViewer",
              `The ${label} plugin's check reports no account.`,
              "unauthenticated",
            ),
          )
        : Effect.succeed(account);
    },
    listChangeRequests:
      listChangeRequests === null
        ? unsupported("listChangeRequests")
        : Effect.fn("PluginPullRequestProvider.listChangeRequests")(function* (request) {
            const context = yield* input.resolveContext(request.cwd, { refresh: false });
            if (context === null)
              return yield* failure(
                "listChangeRequests",
                `This folder's repository is not on ${label}.`,
              );
            const filters = request.filters ?? {};
            const page = yield* listChangeRequests({
              cwd: request.cwd,
              context,
              state: request.state,
              involvement: request.involvement,
              limit: request.limit,
              filters: {
                ...filters,
                ...(filters.author === undefined
                  ? {}
                  : { author: resolvePullRequestAuthorFilter(filters.author, request.viewer) }),
                ...(request.query === undefined ? {} : { query: request.query }),
              },
              cursor: request.cursor?.resumeAfter,
              path: request.path,
            }).pipe(
              Effect.mapError(
                (cause) =>
                  // Shown beside the project on the page, as the plugin's own reason.
                  new PullRequestProviderError({
                    provider: kind,
                    operation: "listChangeRequests",
                    reason: "failed",
                    detail: cause.detail,
                    accessHint: `The ${label} plugin's listChangeRequests failed: ${cause.detail}`,
                    cause,
                  }),
              ),
            );
            return {
              items: page.items.map((row) =>
                listedOf(
                  row,
                  request.viewer,
                  request.involvement === "reviewing",
                  instance.listFilters.includes("draft") ? filters.draft : undefined,
                  unreported,
                ),
              ),
              truncated: page.next !== null,
              continues: page.next !== null,
              ...(page.next === null ? {} : { resumeAfter: page.next }),
            };
          }),
    getChangeRequest: Effect.fn("PluginPullRequestProvider.getChangeRequest")(function* (ref) {
      const { found, context } = yield* read("getChangeRequest", ref);
      // An ended one's checks matter to no one, so they cost the host nothing. A failed list
      // reads as none listed, so a watch neither fails nor waits on them.
      const checks =
        instance.listChecks === null || found.state !== "open"
          ? null
          : yield* instance
              .listChecks({ cwd: ref.cwd, context, number: ref.number })
              .pipe(
                Effect.catch((error) =>
                  Effect.succeed(`${label} could not list its checks: ${error.detail}`),
                ),
              );
      return detailOf(found, yield* nowIso, checks);
    }),
    getChangeRequestSummary: Effect.fn("PluginPullRequestProvider.getChangeRequestSummary")(
      function* (ref) {
        const { found } = yield* read("getChangeRequestSummary", ref);
        return summaryOf(found, yield* nowIso);
      },
    ),
    // Without `listComments`, none, marked as possibly more. Line comments come as comments on
    // their file: a plugin lists no review threads.
    getChangeRequestActivity: Effect.fn("PluginPullRequestProvider.getChangeRequestActivity")(
      function* (ref) {
        if (instance.listComments === null)
          return {
            comments: [],
            commentCount: 0,
            commentsTruncated: true,
            reviewThreads: [],
            reviewThreadsTruncated: true,
            commits: [],
          };
        // The detail read beside this one checks the repository; the host needs no second lookup.
        const context = yield* input.resolveContext(ref.cwd);
        if (context === null)
          return yield* failure(
            "getChangeRequestActivity",
            `This folder's repository is not on ${label}.`,
          );
        const listed = yield* instance
          .listComments({ cwd: ref.cwd, context, number: ref.number })
          .pipe(Effect.mapError(fromPlugin("getChangeRequestActivity")));
        const comments = listed.map((comment): PullRequestComment => ({
          id: comment.id,
          kind: comment.path === undefined ? "issue-comment" : "review-comment",
          author: { login: comment.author, name: null, avatarUrl: null },
          body: comment.body,
          createdAt: comment.createdAt,
          ...(comment.editedAt == null ? {} : { editedAt: comment.editedAt }),
          url: comment.url ?? null,
          path: comment.path ?? null,
          reviewState: null,
        }));
        return {
          comments,
          commentCount: comments.length,
          commentsTruncated: false,
          reviewThreads: [],
          reviewThreadsTruncated: true,
          commits: [],
        };
      },
    ),
    getViewerPermissions: () => Effect.succeed(viewerPermissions),
    ...(listLabels === null
      ? {}
      : {
          listRepositoryLabels: Effect.fn("PluginPullRequestProvider.listRepositoryLabels")(
            function* (request) {
              const context = yield* input.resolveContext(request.cwd, { refresh: false });
              if (context === null)
                return yield* failure(
                  "listRepositoryLabels",
                  `This folder's repository is not on ${label}.`,
                );
              const labels = yield* listLabels({
                cwd: request.cwd,
                context,
                query: request.query ?? "",
                limit: LABEL_SEARCH_LIMIT + 1,
              }).pipe(Effect.mapError(fromPlugin("listRepositoryLabels")));
              return {
                items: labels
                  .slice(0, LABEL_SEARCH_LIMIT)
                  .map((found) => ({ name: found.name, color: found.color ?? null })),
                truncated: labels.length > LABEL_SEARCH_LIMIT,
              };
            },
          ),
        }),
    getDiff: unsupported("getDiff"),
    runAction: Effect.fn("PluginPullRequestProvider.runAction")(function* (request) {
      const action = request.action;
      if (action !== "ready" && action !== "merge")
        return yield* failure("runAction", `${label} cannot ${action} a change request.`);
      if (action === "merge") {
        // Read right before merging: what the row showed may be minutes old, and a host that
        // merges once it can would take a merge of an unmergeable one as a request to wait.
        const { found, context } = yield* read("runAction", request);
        const refusal =
          found.state !== "open"
            ? `It is already ${found.state}.`
            : found.isDraft === true
              ? "It is a draft. Mark it ready for review first."
              : found.mergeable !== true
                ? (found.mergeBlockedReason ?? `${label} does not report it as mergeable now.`)
                : // The head an agent checked may have moved since: this read is the last one.
                  request.expectedHeadSha !== undefined &&
                    !sameHead(found.headSha, request.expectedHeadSha)
                  ? `The head is now ${found.headSha ?? "unknown"}, not ${request.expectedHeadSha}. Review the new commits first.`
                  : null;
        if (refusal !== null) return yield* failure("runAction", refusal);
        return yield* instance
          .runAction({
            cwd: request.cwd,
            context,
            number: request.number,
            action,
            method: request.mergeMethod,
            // A command that takes {headSha} has the host refuse a head pushed after this read.
            headSha: found.headSha,
          })
          .pipe(Effect.mapError(fromPlugin("runAction")));
      }
      const { context } = yield* read("runAction", request);
      yield* instance
        .runAction({ cwd: request.cwd, context, number: request.number, action })
        .pipe(Effect.mapError(fromPlugin("runAction")));
    }),
    comment: unsupported("comment"),
    submitReview: unsupported("submitReview"),
    listReviewerCandidates: unsupported("listReviewerCandidates"),
    setReviewerRequest: unsupported("setReviewerRequest"),
    replyToThread: unsupported("replyToThread"),
    setReaction: unsupported("setReaction"),
    setThreadResolution: unsupported("setThreadResolution"),
  };
}

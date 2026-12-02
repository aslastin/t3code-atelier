import type {
  ChangeRequest,
  PullRequestCapabilities,
  PullRequestMergeCapabilities,
  PullRequestViewerPermissions,
  SourceControlProviderError,
  SourceControlProviderKind,
} from "@t3tools/contracts";
import {
  PullRequestProviderError,
  type ProviderChangeRequestDetail,
  type ProviderChangeRequestSummary,
  type PullRequestProviderApi,
} from "@t3tools/source-control-core/server/PullRequestProvider";
import type * as SourceControlProvider from "@t3tools/source-control-core/server/SourceControlProvider";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import type { HostPluginDriverInstance } from "./ManifestSourceControlDriver.ts";

// As `PullRequestService.isHeadSha`: an abbreviated head of seven or more hex digits matches.
const sameHead = (head: string | undefined, expected: string) => {
  if (head === undefined) return false;
  const wanted = expected.toLowerCase();
  return /^[0-9a-f]{7,}$/.test(wanted) ? head.toLowerCase().startsWith(wanted) : head === expected;
};

/**
 * Atelier fork: a host plugin's change requests behind the interface built-in hosts serve pull
 * requests through. It reads one by number, for agents too, and runs the actions its commands
 * turn on; listing and reading one in the app are not plugin commands yet, so `actionsOnly`
 * keeps those surfaces off and everything else answers that the host does not offer it.
 */
export function makePluginPullRequestProvider(input: {
  readonly kind: SourceControlProviderKind;
  readonly label: string;
  readonly instance: HostPluginDriverInstance;
  /** The folder's remote, when the folder's host is this plugin. */
  readonly resolveContext: (
    cwd: string,
  ) => Effect.Effect<SourceControlProvider.SourceControlProviderContext | null>;
}): PullRequestProviderApi {
  const { kind, label, instance } = input;
  const capabilities: PullRequestCapabilities = {
    diff: false,
    comment: false,
    actions: [...instance.actions],
    mergeMethods: [...instance.mergeMethods],
    search: false,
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
    // same number is another change request.
    const asked = ref.repository.trim().toLowerCase();
    const answered = sourceControlDefinitions
      .parseChangeRequestUrl(found.url)
      ?.link.repository.toLowerCase();
    if (answered !== asked)
      return yield* failure(
        operation,
        `#${ref.number} in this checkout is ${answered ?? "another repository"}'s, not ${ref.repository}'s. Open the project of ${ref.repository}.`,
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
    mergeability: found.mergeable === true ? "mergeable" : "unknown",
    ...(found.changes === undefined
      ? {}
      : {
          additions: found.changes.additions,
          deletions: found.changes.deletions,
          changedFiles: found.changes.changedFiles,
        }),
    ...(found.headSha === undefined ? {} : { headSha: found.headSha }),
  });

  const detailOf = (found: ChangeRequest, nowIso: string): ProviderChangeRequestDetail => {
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
      // Not read through the plugin: a placeholder keeps an agent from taking none for passing.
      checks: [
        {
          name: `${label} checks`,
          status: "neutral",
          description:
            found.mergeBlockedReason ?? `${label} does not list its checks through the plugin.`,
          url: null,
          placeholder: true,
          neverListed: true,
        },
      ],
      mergeCapabilities,
      viewerPermissions,
    };
  };

  const nowIso = DateTime.now.pipe(Effect.map(DateTime.formatIso));

  return {
    kind,
    capabilities,
    actionsOnly: true,
    getViewer: unsupported("getViewer"),
    listChangeRequests: unsupported("listChangeRequests"),
    getChangeRequest: Effect.fn("PluginPullRequestProvider.getChangeRequest")(function* (ref) {
      const { found } = yield* read("getChangeRequest", ref);
      return detailOf(found, yield* nowIso);
    }),
    getChangeRequestSummary: Effect.fn("PluginPullRequestProvider.getChangeRequestSummary")(
      function* (ref) {
        const { found } = yield* read("getChangeRequestSummary", ref);
        return summaryOf(found, yield* nowIso);
      },
    ),
    // Comments are not read through the plugin: none, marked as possibly more.
    getChangeRequestActivity: () =>
      Effect.succeed({
        comments: [],
        commentCount: 0,
        commentsTruncated: true,
        reviewThreads: [],
        reviewThreadsTruncated: true,
        commits: [],
      }),
    getViewerPermissions: () => Effect.succeed(viewerPermissions),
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

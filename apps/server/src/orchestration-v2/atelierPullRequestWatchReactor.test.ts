import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import {
  CommandId,
  EventId,
  type ModelSelection,
  type OrchestrationV2DomainEvent,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  type PullRequestComment,
  type PullRequestDetail,
  SourceControlProviderKind,
  ThreadId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import { CodexProviderCapabilitiesV2 } from "./Adapters/CodexAdapterV2.ts";
import * as Orchestrator from "./Orchestrator.ts";
import * as ProjectStore from "./ProjectStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderAdapterRegistry from "./ProviderAdapterRegistry.ts";
import * as PullRequestWatchReactor from "./PullRequestWatchReactor.ts";
import * as ProviderReplayHarness from "./testkit/ProviderReplayHarness.ts";

// Atelier fork: the watch cases of host plugins. The harness is the one of
// PullRequestWatchReactor.test.ts, which keeps its helpers to itself.
const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;

const driver = ProviderDriverKind.make("codex");
const orchestrationAdapter = {
  instanceId: modelSelection.instanceId,
  driver,
  getCapabilities: () => Effect.succeed(CodexProviderCapabilitiesV2),
  planSelectionTransition: () => Effect.succeed({ type: "apply_on_next_turn" }),
  openSession: () => Effect.die("sessions are not used by pull request watch tests"),
} as ProviderAdapter.ProviderAdapterV2["Service"];

const layerDatabase = SqlitePersistence.layerMemory;

const layerTest = Layer.mergeAll(
  ProviderReplayHarness.layerWithRegistry(
    { name: "atelier-pr-watch-reactor" },
    ProviderAdapterRegistry.layerFromAdapters([orchestrationAdapter]),
    {
      databaseLayer: layerDatabase,
      runEffectWorker: false,
      settings: {
        providerInstances: {
          [modelSelection.instanceId]: { driver, enabled: true },
        },
      },
    },
  ),
  ProjectStore.layer.pipe(Layer.provide(layerDatabase)),
  ProjectionStore.layer.pipe(Layer.provide(layerDatabase)),
).pipe(Layer.provide(NodeCrypto.layer));

const layerWatchSource = (
  overrides: Partial<PullRequestWatchReactor.PullRequestWatchSource["Service"]> = {},
) =>
  Layer.succeed(PullRequestWatchReactor.PullRequestWatchSource, {
    detail: () => Effect.die("unused PullRequestWatchSource.detail"),
    activity: () =>
      Effect.succeed({
        comments: [],
        commentCount: 0,
        commentsTruncated: false,
        reviewThreads: [],
        commits: [],
      }),
    threadComments: () => Effect.succeed({ comments: [], nextCursor: null, hasMore: false }),
    watchFingerprint: () => Effect.succeed(null),
    invalidate: () => Effect.void,
    changes: () => Stream.never,
    ...overrides,
  });

const watchedPullRequestDetail = (input: {
  readonly projectId: ProjectId;
  readonly number: number;
  readonly at: string;
}): PullRequestDetail => ({
  provider: SourceControlProviderKind.make("github"),
  capabilities: {
    diff: true,
    comment: true,
    actions: [],
    mergeMethods: [],
    search: false,
    checksAlwaysReport: true,
    review: { inlineComment: false, reply: false, resolve: false, verdicts: [] },
    reviewers: { request: false, listCandidates: false },
  },
  viewerPermissions: {
    actions: [],
    comment: true,
    resolve: true,
    verdicts: [],
    requestReviewers: false,
  },
  projectId: input.projectId,
  projectTitle: "Watch wake",
  workspaceRoot: "/workspace/watch",
  repository: "pingdotgg/t3code",
  number: input.number,
  title: "Watched pull request",
  body: "",
  url: `https://github.com/pingdotgg/t3code/pull/${input.number}`,
  author: { login: "agent-user", name: null, avatarUrl: null },
  state: "open",
  isDraft: false,
  mergeability: "mergeable",
  additions: 1,
  deletions: 0,
  changedFiles: 1,
  headBranch: "feature",
  headSha: "abc1234def",
  baseBranch: "main",
  createdAt: input.at,
  updatedAt: input.at,
  mergedAt: null,
  closedAt: null,
  reviewers: [],
  labels: [],
  checks: [{ name: "lint", status: "failure", description: null, url: null }],
  mergeCapabilities: { merge: true, squash: true, rebase: true },
  viewer: "agent-user",
});

const seedProject = (input: {
  readonly projectId: ProjectId;
  readonly title: string;
  readonly workspaceRoot: string;
  readonly defaultModelSelection: ModelSelection | null;
  readonly createdAt: string;
}) =>
  Effect.flatMap(ProjectStore.ProjectStoreV2, (projects) =>
    projects.apply({
      sequence: 0,
      eventId: EventId.make(`seed:${input.projectId}`),
      aggregateKind: "project",
      aggregateId: input.projectId,
      occurredAt: input.createdAt,
      commandId: null,
      causationEventId: null,
      correlationId: null,
      metadata: {},
      type: "project.created",
      payload: {
        projectId: input.projectId,
        title: input.title,
        workspaceRoot: input.workspaceRoot,
        defaultModelSelection: input.defaultModelSelection,
        scripts: [],
        createdAt: input.createdAt,
        updatedAt: input.createdAt,
      },
    }),
  );

it.layer(layerTest)("PullRequestWatchReactor with a host plugin", (it) => {
  it.effect.each([
    { end: "merged", until: undefined },
    { end: "closed", until: "merged" },
  ] as const)(
    "follows a host plugin's change request through its snapshot until it is $end",
    ({ end, until }) =>
      Effect.gen(function* () {
        sourceControlDefinitions.setHostPlugins("watch-reactor-test", [
          {
            id: SourceControlProviderKind.make("perch"),
            label: "Perch",
            vcs: ["kite"],
            remoteMatch: "^kite://(?<repository>.+)$",
            webUrl: "https://perch.example",
            changeRequestUrl: "{webUrl}/{repository}/review/{number}",
            iconSvg: null,
            changeRequestIconSvg: null,
          },
        ]);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => sourceControlDefinitions.setHostPlugins("watch-reactor-test", [])),
        );
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const threadId = ThreadId.make(`runtime-pull-request-watch-plugin-${end}`);
        const projectId = ProjectId.make(`pr-watch-plugin-${end}-project`);
        yield* seedProject({
          projectId,
          title: "Watch plugin",
          workspaceRoot: `/workspace/watch-plugin-${end}`,
          defaultModelSelection: null,
          createdAt: "2026-10-01T00:00:00.000Z",
        });
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`pr-watch-plugin-${end}-create`),
          threadId,
          projectId,
          title: "Watch plugin",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
        const key = { host: "perch.example", repository: "nest", number: 41 };
        yield* orchestrator.dispatch({
          type: "thread.pull-request.watch",
          commandId: CommandId.make(`pr-watch-plugin-${end}-start`),
          threadId,
          ...key,
          watching: true,
          link: { url: "https://perch.example/nest/review/41", source: "agent" },
          ...(until === undefined ? {} : { until }),
        });
        const snapshot = (state: "open" | "merged" | "closed", at: string) =>
          orchestrator.dispatch({
            type: "thread.pull-request-link.sync",
            commandId: CommandId.make(`pr-watch-plugin-${end}-${state}`),
            threadId,
            ...key,
            snapshot: {
              state,
              title: "Watched change request",
              headBranch: "feature",
              baseBranch: "trunk",
              isDraft: false,
              updatedAt: at,
              syncedAt: at,
              // Blocked: a host plugin's no reads as unknown mergeability.
              ...(state === "open"
                ? { mergeability: "unknown" as const, mergeBlockedReason: "Needs a ship" }
                : state === "merged"
                  ? { mergedAt: at }
                  : { closedAt: at }),
            },
            stack: null,
          });
        // The sync reads the host into the snapshot; the watch only follows it.
        const reads = yield* Ref.make(0);
        const read = Ref.update(reads, (count) => count + 1);
        const domainEvents = yield* PubSub.unbounded<OrchestrationV2DomainEvent>({ replay: 16 });
        const recorded = yield* Queue.unbounded<"kept" | "ended">();
        const reactor = yield* PullRequestWatchReactor.makeFromSource.pipe(
          Effect.provide(
            Layer.mergeAll(
              NodeServices.layer,
              NodeCrypto.layer,
              // Earlier tests can leave watches in other projects; only this one's reads count.
              layerWatchSource({
                watchFingerprint: (input) =>
                  (input.projectId === projectId ? read : Effect.void).pipe(Effect.as(null)),
                invalidate: ({ reference }) =>
                  reference?.projectId === projectId ? read : Effect.void,
                detail: (input) =>
                  (input.projectId === projectId ? read : Effect.void).pipe(
                    Effect.andThen(Effect.die("read the host")),
                  ),
                activity: (input) =>
                  (input.projectId === projectId ? read : Effect.void).pipe(
                    Effect.andThen(Effect.die("read the host")),
                  ),
                changes: (input) =>
                  Stream.fromEffect(input.projectId === projectId ? read : Effect.void).pipe(
                    Stream.concat(Stream.never),
                  ),
              }),
              Layer.succeed(Orchestrator.OrchestratorV2, {
                ...orchestrator,
                dispatch: (command) =>
                  orchestrator
                    .dispatch(command)
                    .pipe(
                      Effect.tap(() =>
                        command.type === "thread.pull-request-watch.sync" &&
                        command.threadId === threadId
                          ? Queue.offer(recorded, command.watch === null ? "ended" : "kept")
                          : Effect.void,
                      ),
                    ),
                streamDomainEvents: Stream.fromPubSub(domainEvents),
              }),
            ),
          ),
        );
        const publish = (dispatched: {
          readonly storedEvents: ReadonlyArray<{ event: OrchestrationV2DomainEvent }>;
        }) =>
          PubSub.publishAll(
            domainEvents,
            dispatched.storedEvents.map((stored) => stored.event),
          );
        yield* reactor.start();
        const watchNow = Effect.map(
          orchestrator.getThreadShell(threadId),
          (thread) => thread?.pullRequests?.[0]?.watch,
        );
        // No check will run, so the watch holds its thread only when the agent said "merged",
        // even before the sync reads the change request, or if it never can.
        yield* reactor.sweep;
        assert.strictEqual(yield* Queue.take(recorded), "kept");
        // The first snapshot is the baseline, recorded once.
        yield* snapshot("open", "2026-10-02T12:00:00.000Z");
        yield* reactor.sweep;
        assert.strictEqual(yield* Queue.take(recorded), "kept");
        assert.deepInclude(yield* watchNow, {
          checksPending: false,
          ...(until === undefined ? {} : { until }),
        });
        // A push asks again whether checks run, and the answer comes back at once.
        yield* publish(
          yield* orchestrator.dispatch({
            type: "thread.pull-request-watch.checks-reopen",
            commandId: CommandId.make(`pr-watch-plugin-${end}-pushed`),
            threadId,
          }),
        );
        assert.strictEqual(yield* Queue.take(recorded), "kept");
        assert.deepInclude(yield* watchNow, { checksPending: false });
        for (let sweep = 0; sweep < 5; sweep++) {
          yield* TestClock.adjust("2 minutes");
          yield* reactor.sweep;
        }

        // The sync seeing it end wakes the thread at once, before the next sweep.
        yield* publish(yield* snapshot(end, "2026-10-02T12:20:00.000Z"));
        assert.strictEqual(yield* Queue.take(recorded), "ended");
        assert.isUndefined(yield* watchNow);
        const wakes = (yield* orchestrator.getThreadRecords(threadId, [
          "messages",
        ])).messages.filter((message) => message.notification != null);
        assert.deepEqual(
          wakes.map((message) => message.notification?.summary),
          [`#41: ${end}, stopped watching`],
        );
        assert.include(
          wakes[0]!.text,
          end === "merged" ? "was merged into trunk, so" : "was closed without merging",
        );
        assert.strictEqual(yield* Ref.get(reads), 0);
      }),
  );

  it.effect(
    "wakes on a host plugin's checks, read on the quiet cadence and never for comments",
    () =>
      Effect.gen(function* () {
        sourceControlDefinitions.setHostPlugins("watch-reactor-checks-test", [
          {
            id: SourceControlProviderKind.make("perch"),
            label: "Perch",
            vcs: ["kite"],
            remoteMatch: "^kite://(?<repository>.+)$",
            webUrl: "https://perch.example",
            changeRequestUrl: "{webUrl}/{repository}/review/{number}",
            iconSvg: null,
            changeRequestIconSvg: null,
            watch: { checks: true },
          },
        ]);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() =>
            sourceControlDefinitions.setHostPlugins("watch-reactor-checks-test", []),
          ),
        );
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const threadId = ThreadId.make("runtime-pull-request-watch-plugin-checks");
        const projectId = ProjectId.make("pr-watch-plugin-checks-project");
        yield* seedProject({
          projectId,
          title: "Watch plugin checks",
          workspaceRoot: "/workspace/watch-plugin-checks",
          defaultModelSelection: null,
          createdAt: "2026-10-01T00:00:00.000Z",
        });
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make("pr-watch-plugin-checks-create"),
          threadId,
          projectId,
          title: "Watch plugin checks",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
        yield* orchestrator.dispatch({
          type: "thread.pull-request.watch",
          commandId: CommandId.make("pr-watch-plugin-checks-start"),
          threadId,
          host: "perch.example",
          repository: "nest",
          number: 41,
          watching: true,
          link: { url: "https://perch.example/nest/review/41", source: "agent" },
          until: "checks",
        });
        let checks: PullRequestDetail["checks"] = [
          { name: "build", status: "pending", description: null, url: null, required: true },
        ];
        const reads = yield* Ref.make({ detail: 0, activity: 0 });
        const reactor = yield* PullRequestWatchReactor.makeFromSource.pipe(
          Effect.provide(
            Layer.mergeAll(
              NodeServices.layer,
              NodeCrypto.layer,
              layerWatchSource({
                watchFingerprint: () => Effect.succeed(null),
                invalidate: () => Effect.void,
                // Earlier tests can leave watches in other projects; only this one's reads count.
                detail: (input) =>
                  Ref.update(reads, (count) =>
                    input.projectId === projectId ? { ...count, detail: count.detail + 1 } : count,
                  ).pipe(
                    Effect.as({
                      ...watchedPullRequestDetail({
                        projectId,
                        number: 41,
                        at: "2026-10-02T12:00:00.000Z",
                      }),
                      url: "https://perch.example/nest/review/41",
                      capabilities: {
                        ...watchedPullRequestDetail({ projectId, number: 41, at: "" }).capabilities,
                        checksAlwaysReport: false,
                      },
                      // Blocked: a host plugin's no reads as unknown, which is not in flight.
                      mergeability: "unknown" as const,
                      checks,
                    }),
                  ),
                activity: (input) =>
                  Ref.update(reads, (count) =>
                    input.projectId === projectId
                      ? { ...count, activity: count.activity + 1 }
                      : count,
                  ).pipe(Effect.andThen(Effect.die("read the comments"))),
              }),
            ),
          ),
        );
        const detailReads = Effect.map(Ref.get(reads), (count) => count.detail);
        const summaries = Effect.map(
          orchestrator.getThreadRecords(threadId, ["messages"]),
          ({ messages }) => messages.flatMap((message) => message.notification?.summary ?? []),
        );
        const sweepAfter = (time: `${number} minutes`) =>
          TestClock.adjust(time).pipe(Effect.andThen(reactor.sweep));

        // While a check runs, every sweep reads it.
        yield* reactor.sweep;
        yield* sweepAfter("2 minutes");
        assert.strictEqual(yield* detailReads, 2);
        checks = [{ ...checks[0]!, status: "failure", url: "https://ci.example/1" }];
        yield* sweepAfter("2 minutes");
        assert.deepEqual(yield* summaries, ["#41: checks failed"]);
        assert.strictEqual(yield* detailReads, 3);

        // Once they finished, only the quiet reread reads it, ten minutes after the last read.
        for (let sweep = 0; sweep < 4; sweep++) yield* sweepAfter("2 minutes");
        assert.strictEqual(yield* detailReads, 3);
        yield* sweepAfter("2 minutes");
        assert.strictEqual(yield* detailReads, 4);
        // Its snapshot moves with comments too, so only a new state prompts a read.
        const synced = (state: "open" | "merged", at: string) =>
          orchestrator.dispatch({
            type: "thread.pull-request-link.sync",
            commandId: CommandId.make(`pr-watch-plugin-checks-${state}-${at}`),
            threadId,
            host: "perch.example",
            repository: "nest",
            number: 41,
            snapshot: {
              state,
              title: "Watched change request",
              headBranch: "feature",
              baseBranch: "main",
              isDraft: false,
              updatedAt: at,
              syncedAt: at,
            },
            stack: null,
          });
        yield* synced("open", "2026-10-02T12:30:00.000Z");
        yield* sweepAfter("2 minutes");
        assert.strictEqual(yield* detailReads, 5);
        yield* synced("open", "2026-10-02T12:32:00.000Z");
        yield* sweepAfter("2 minutes");
        assert.strictEqual(yield* detailReads, 5);
        assert.strictEqual((yield* Ref.get(reads)).activity, 0);
        assert.deepInclude(
          (yield* orchestrator.getThreadShell(threadId))?.pullRequests?.[0]?.watch,
          { checksPending: false, failedChecks: ["build"] },
        );
      }),
  );

  it.effect.each([
    // Its lookups print conflicts, so the snapshot shows one and no read is needed.
    { name: "conflict", watch: { conflicts: true }, wake: "#41: merge conflict" },
    // listComments reports comments, which a watch reads; the account's own are no news.
    { name: "comment", watch: { comments: true }, wake: "#41: new comments" },
  ] as const)(
    "wakes on what a host plugin reports beyond its state ($name)",
    ({ name, watch, wake }) =>
      Effect.gen(function* () {
        sourceControlDefinitions.setHostPlugins(`watch-reactor-${name}-test`, [
          {
            id: SourceControlProviderKind.make("perch"),
            label: "Perch",
            vcs: ["kite"],
            remoteMatch: "^kite://(?<repository>.+)$",
            webUrl: "https://perch.example",
            changeRequestUrl: "{webUrl}/{repository}/review/{number}",
            iconSvg: null,
            changeRequestIconSvg: null,
            watch,
          },
        ]);
        yield* Effect.addFinalizer(() =>
          Effect.sync(() =>
            sourceControlDefinitions.setHostPlugins(`watch-reactor-${name}-test`, []),
          ),
        );
        const orchestrator = yield* Orchestrator.OrchestratorV2;
        const threadId = ThreadId.make(`runtime-pull-request-watch-plugin-${name}`);
        const projectId = ProjectId.make(`pr-watch-plugin-${name}-project`);
        yield* seedProject({
          projectId,
          title: "Watch plugin events",
          workspaceRoot: `/workspace/watch-plugin-${name}`,
          defaultModelSelection: null,
          createdAt: "2026-10-01T00:00:00.000Z",
        });
        yield* orchestrator.dispatch({
          type: "thread.create",
          createdBy: "user",
          creationSource: "web",
          commandId: CommandId.make(`pr-watch-plugin-${name}-create`),
          threadId,
          projectId,
          title: "Watch plugin events",
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "default",
          branch: null,
          worktreePath: null,
        });
        const key = { host: "perch.example", repository: "nest", number: 41 };
        yield* orchestrator.dispatch({
          type: "thread.pull-request.watch",
          commandId: CommandId.make(`pr-watch-plugin-${name}-start`),
          threadId,
          ...key,
          watching: true,
          link: { url: "https://perch.example/nest/review/41", source: "agent" },
        });
        const synced = (mergeability: "mergeable" | "conflicting", at: string) =>
          orchestrator.dispatch({
            type: "thread.pull-request-link.sync",
            commandId: CommandId.make(`pr-watch-plugin-${name}-${at}`),
            threadId,
            ...key,
            snapshot: {
              state: "open",
              title: "Watched change request",
              headBranch: "feature",
              baseBranch: "main",
              isDraft: false,
              updatedAt: at,
              syncedAt: at,
              mergeability,
            },
            stack: null,
          });
        let comments: ReadonlyArray<PullRequestComment> = [];
        const comment = (id: string, login: string, at: string): PullRequestComment => ({
          id,
          kind: "issue-comment",
          author: { login, name: null, avatarUrl: null },
          body: `Comment ${id}`,
          createdAt: at,
          url: null,
          path: null,
          reviewState: null,
        });
        const reads = yield* Ref.make(0);
        const reactor = yield* PullRequestWatchReactor.makeFromSource.pipe(
          Effect.provide(
            Layer.mergeAll(
              NodeServices.layer,
              NodeCrypto.layer,
              layerWatchSource({
                watchFingerprint: () => Effect.succeed(null),
                invalidate: () => Effect.void,
                detail: (input) =>
                  Ref.update(reads, (count) =>
                    input.projectId === projectId ? count + 1 : count,
                  ).pipe(
                    Effect.as({
                      ...watchedPullRequestDetail({
                        projectId,
                        number: 41,
                        at: "2026-10-02T12:00:00.000Z",
                      }),
                      url: "https://perch.example/nest/review/41",
                      checks: [],
                      viewer: "wren",
                    }),
                  ),
                activity: () =>
                  Effect.succeed({
                    comments,
                    commentCount: comments.length,
                    commentsTruncated: false,
                    reviewThreadsTruncated: false,
                    reviewThreads: [],
                    commits: [],
                  }),
              }),
            ),
          ),
        );
        const summaries = Effect.map(
          orchestrator.getThreadRecords(threadId, ["messages"]),
          ({ messages }) => messages.flatMap((message) => message.notification?.summary ?? []),
        );
        yield* synced("mergeable", "2026-10-02T12:00:00.000Z");
        yield* reactor.sweep;
        yield* TestClock.adjust("2 minutes");
        if (name === "conflict") {
          yield* synced("conflicting", "2026-10-02T12:02:00.000Z");
        } else {
          comments = [
            comment("8", "wren", "2026-10-02T13:00:00.000Z"),
            comment("9", "owl", "2026-10-02T13:01:00.000Z"),
          ];
          yield* synced("mergeable", "2026-10-02T13:01:00.000Z");
        }
        yield* reactor.sweep;
        assert.deepEqual(yield* summaries, [wake]);
        const [woken] = (yield* orchestrator.getThreadRecords(threadId, [
          "messages",
        ])).messages.filter((message) => message.notification != null);
        if (name === "comment") {
          assert.include(woken!.text, "1 new comment:");
          assert.notInclude(woken!.text, "wren");
        } else {
          // The sync reads conflicts with the state, so the watch reads nothing itself.
          assert.include(woken!.text, "The branch now conflicts with main.");
          assert.strictEqual(yield* Ref.get(reads), 0);
        }
      }),
  );
});

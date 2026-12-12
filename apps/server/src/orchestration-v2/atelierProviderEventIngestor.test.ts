import { assert, it } from "@effect/vitest";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  type ModelSelection,
  NodeId,
  type OrchestrationV2AppThread,
  PlanId,
  ProviderDriverKind,
  ProviderInstanceId,
  RunId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as EventSink from "./EventSink.ts";
import * as EventStore from "./EventStore.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderEventIngestor from "./ProviderEventIngestor.ts";
import * as ThreadCommandExecutor from "./ThreadCommandExecutor.ts";

// Atelier fork: how the ingestor treats the proposals of Plan mode.
const layerDatabase = SqlitePersistence.layerMemory;
const layerStores = Layer.merge(
  EventStore.layer,
  ProjectionStore.layer.pipe(Layer.provide(NodeCrypto.layer)),
).pipe(Layer.provide(layerDatabase));
const layerEventSink = EventSink.layer.pipe(
  Layer.provide(Layer.mergeAll(layerStores, layerDatabase)),
);
const layerGit = GitVcsDriver.layer.pipe(
  Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "atelier-ingestor-git-" })),
  Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
);
const layerNoInstances = Layer.succeed(ProviderInstanceRegistry.ProviderInstanceRegistry, {
  getInstance: () => Effect.undefined,
  listInstances: Effect.succeed([]),
  listUnavailable: Effect.succeed([]),
  streamChanges: Stream.never,
  subscribeChanges: Effect.die("unused ProviderInstanceRegistry.subscribeChanges"),
});
const layerTest = Layer.mergeAll(
  layerStores,
  layerEventSink,
  IdAllocator.layer,
  ProviderEventIngestor.layer.pipe(
    Layer.provide(
      Layer.mergeAll(
        layerNoInstances,
        layerStores,
        layerEventSink,
        IdAllocator.layer,
        ThreadCommandExecutor.layer,
        layerGit,
      ),
    ),
  ),
).pipe(Layer.provide(NodeCrypto.layer));

const modelSelection = {
  instanceId: ProviderInstanceId.make("codex"),
  model: "gpt-5.4",
} satisfies ModelSelection;
const CODEX_DRIVER = ProviderDriverKind.make("codex");

it.layer(layerTest)("ProviderEventIngestorV2 in Plan mode", (it) => {
  it.effect(
    "a refined proposal replaces the earlier one, and a repeated snapshot leaves an implemented or reopened plan as it is",
    () =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const eventSink = yield* EventSink.EventSinkV2;
        const projectionStore = yield* ProjectionStore.ProjectionStoreV2;
        const ingestor = yield* ProviderEventIngestor.ProviderEventIngestorV2;
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const projectId = yield* idAllocator.allocate.project({
          fixtureName: "atelier-provider-event-ingestor",
        });
        const threadId = yield* idAllocator.allocate.thread({
          fixtureName: "atelier-provider-event-ingestor",
          projectId,
        });
        const thread: OrchestrationV2AppThread = {
          createdBy: "user",
          creationSource: "web",
          id: threadId,
          projectId,
          title: "Plan proposals",
          providerInstanceId: modelSelection.instanceId,
          modelSelection,
          runtimeMode: "full-access",
          interactionMode: "plan",
          branch: null,
          worktreePath: null,
          branchPullRequest: null,
          activeOrderKey: null,
          activeProviderThreadId: idAllocator.derive.providerThread({
            driver: CODEX_DRIVER,
            nativeThreadId: "native-thread",
          }),
          lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: threadId },
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
          archivedAt: null,
          settledOverride: null,
          settledAt: null,
          lastVisitedAt: null,
          deletedAt: null,
        };
        const threadEvent = {
          id: yield* idAllocator.allocate.event({ threadId }),
          type: "thread.created" as const,
          threadId,
          occurredAt: now,
          payload: thread,
        };
        yield* eventSink.write({ events: [threadEvent] });
        const providerSessionId = yield* idAllocator.allocate.providerSession({
          providerInstanceId: modelSelection.instanceId,
          threadId,
        });

        const proposal = (id: string) => ({
          id: PlanId.make(id),
          threadId,
          nodeId: NodeId.make(id),
          kind: "proposed_plan" as const,
          runId: null,
          status: "active" as const,
          markdown: id,
        });
        const first = proposal("original");
        const revised = proposal("revised");
        const capture = (plan: ReturnType<typeof proposal>) =>
          ingestor.ingestNormalized({
            providerSessionId,
            providerInstanceId: modelSelection.instanceId,
            threadId,
            event: { type: "plan.updated", driver: CODEX_DRIVER, plan },
          });
        yield* capture(first);
        yield* capture(revised);
        assert.equal((yield* projectionStore.getPlan(threadId, first.id))?.status, "superseded");

        yield* projectionStore.apply({
          ...threadEvent,
          type: "plan.updated",
          payload: { ...revised, status: "completed", implementationThreadId: threadId },
        });
        yield* capture(revised);
        assert.equal((yield* projectionStore.getPlan(threadId, revised.id))?.status, "completed");

        const reopened = { ...revised, lastRevertedImplementationRunId: RunId.make("reverted") };
        yield* projectionStore.apply({ ...threadEvent, type: "plan.updated", payload: reopened });
        yield* capture(revised);
        assert.deepEqual(yield* projectionStore.getPlan(threadId, revised.id), reopened);
      }),
  );
});

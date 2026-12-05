import {
  type EnvironmentId,
  type ProjectId,
  type ThreadId,
  type ThreadTopic,
  type ThreadTopicId,
  ThreadTopicsSnapshot,
  WS_METHODS,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { AsyncResult, type Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import {
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentRpcSubscriptionAtomFamily,
} from "./runtime.ts";

// Atelier fork: topics group a project's threads. They are kept beside the thread shells,
// and clients join the two by thread id.

export interface ThreadTopicsState {
  readonly snapshot: ThreadTopicsSnapshot;
  /** From the offline cache: the server has not answered since the environment connected. */
  readonly cached: boolean;
}

/** The last topics snapshot per environment, as JSON; null where the client keeps none. */
export class ThreadTopicsCacheStore extends Context.Reference<{
  readonly load: (environmentId: EnvironmentId) => Effect.Effect<Option.Option<string>>;
  readonly save: (environmentId: EnvironmentId, payload: string) => Effect.Effect<void>;
} | null>("@t3tools/client-runtime/ThreadTopicsCacheStore", {
  defaultValue: () => null,
}) {}

/**
 * `loaded`: there is a snapshot to show, cached or kept from before a failure. `answered`: the
 * server has replied since the subscription started, with a snapshot or an error.
 */
export function threadTopicsProgress(result: AsyncResult.AsyncResult<ThreadTopicsState, unknown>) {
  return {
    loaded: Option.isSome(AsyncResult.value(result)),
    answered:
      !AsyncResult.isInitial(result) && !(AsyncResult.isSuccess(result) && result.value.cached),
  };
}

const ThreadTopicsSnapshotJson = Schema.fromJsonString(Schema.toCodecJson(ThreadTopicsSnapshot));
const decodeThreadTopicsSnapshot = Schema.decodeEffect(ThreadTopicsSnapshotJson);
const encodeThreadTopicsSnapshot = Schema.encodeEffect(ThreadTopicsSnapshotJson);

const loadCachedThreadTopics = Effect.fn("ThreadTopicsCache.load")(function* (
  environmentId: EnvironmentId,
) {
  const store = yield* ThreadTopicsCacheStore;
  if (store === null) return Option.none<ThreadTopicsSnapshot>();
  const stored = yield* store.load(environmentId);
  if (Option.isNone(stored)) return Option.none<ThreadTopicsSnapshot>();
  return yield* decodeThreadTopicsSnapshot(stored.value).pipe(
    Effect.asSome,
    Effect.catch(() => Effect.succeedNone),
  );
});

const saveCachedThreadTopics = Effect.fn("ThreadTopicsCache.save")(
  function* (environmentId: EnvironmentId, snapshot: ThreadTopicsSnapshot) {
    const store = yield* ThreadTopicsCacheStore;
    if (store === null) return;
    yield* store.save(environmentId, yield* encodeThreadTopicsSnapshot(snapshot));
  },
  Effect.catch(() => Effect.logWarning("Could not cache thread topics.")),
);

/**
 * Leads with the last cached snapshot, so a sidebar drawn from the cached shell keeps its topics
 * while the environment connects, and caches every server snapshot. Storage stays off the server
 * path: the subscription starts without waiting for the read, and saves run behind it.
 */
export function withCachedThreadTopics<E, R>(
  environmentId: EnvironmentId,
  live: Stream.Stream<ThreadTopicsSnapshot, E, R>,
): Stream.Stream<ThreadTopicsState, E, R> {
  return Stream.unwrap(
    Effect.gen(function* () {
      const saves = yield* Queue.sliding<ThreadTopicsSnapshot>(1);
      let unsaved: ThreadTopicsSnapshot | undefined;
      const save = (snapshot: ThreadTopicsSnapshot) =>
        saveCachedThreadTopics(environmentId, snapshot).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              if (unsaved === snapshot) unsaved = undefined;
            }),
          ),
        );
      yield* Effect.addFinalizer(() => (unsaved === undefined ? Effect.void : save(unsaved)));
      yield* Effect.forever(Queue.take(saves).pipe(Effect.flatMap(save))).pipe(Effect.forkScoped);

      const cached = Stream.fromEffect(loadCachedThreadTopics(environmentId)).pipe(
        Stream.flatMap(
          Option.match({
            onNone: () => Stream.empty,
            onSome: (snapshot): Stream.Stream<ThreadTopicsState> =>
              Stream.make({ snapshot, cached: true }),
          }),
        ),
      );
      const server = live.pipe(
        Stream.tap((snapshot) =>
          Effect.sync(() => {
            unsaved = snapshot;
          }).pipe(Effect.andThen(Queue.offer(saves, snapshot))),
        ),
        Stream.map((snapshot): ThreadTopicsState => ({ snapshot, cached: false })),
      );
      let answered = false;
      // A cache read that finishes after the server's first snapshot is older than it.
      return Stream.merge(cached, server).pipe(
        Stream.filter((state) => {
          if (!state.cached) answered = true;
          return !state.cached || !answered;
        }),
      );
    }),
  );
}

export function createThreadTopicEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const scheduler = createAtomCommandScheduler();
  return {
    snapshot: createEnvironmentRpcSubscriptionAtomFamily(runtime, {
      label: "environment-data:thread-topics",
      tag: WS_METHODS.subscribeThreadTopics,
      transform: (stream) =>
        Stream.unwrap(
          EnvironmentSupervisor.EnvironmentSupervisor.pipe(
            Effect.map((supervisor) =>
              withCachedThreadTopics(supervisor.target.environmentId, stream),
            ),
          ),
        ),
    }),
    // Serial per environment, so a create and the moves after it land in order.
    mutate: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:thread-topics:mutate",
      tag: WS_METHODS.threadTopicsMutate,
      scheduler,
      concurrency: { mode: "serial", key: ({ environmentId }) => environmentId },
    }),
  };
}

export interface ThreadTopicIndex {
  readonly topicById: ReadonlyMap<ThreadTopicId, ThreadTopic>;
  readonly topicIdByThreadId: ReadonlyMap<ThreadId, ThreadTopicId>;
  /** In display order. */
  readonly topicsByProjectId: ReadonlyMap<ProjectId, readonly ThreadTopic[]>;
}

/** Stands for an environment whose first snapshot has not arrived; a snapshot always indexes anew. */
export const EMPTY_THREAD_TOPIC_INDEX: ThreadTopicIndex = {
  topicById: new Map(),
  topicIdByThreadId: new Map(),
  topicsByProjectId: new Map(),
};

export function compareThreadTopics(left: ThreadTopic, right: ThreadTopic): number {
  if (left.orderKey !== right.orderKey) return left.orderKey < right.orderKey ? -1 : 1;
  return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
}

export function indexThreadTopics(snapshot: ThreadTopicsSnapshot): ThreadTopicIndex {
  const topicById = new Map(snapshot.topics.map((topic) => [topic.id, topic] as const));
  const topicIdByThreadId = new Map<ThreadId, ThreadTopicId>();
  for (const membership of snapshot.memberships) {
    if (topicById.has(membership.topicId)) {
      topicIdByThreadId.set(membership.threadId, membership.topicId);
    }
  }
  const topicsByProjectId = new Map<ProjectId, ThreadTopic[]>();
  for (const topic of [...snapshot.topics].sort(compareThreadTopics)) {
    const topics = topicsByProjectId.get(topic.projectId);
    if (topics) topics.push(topic);
    else topicsByProjectId.set(topic.projectId, [topic]);
  }
  return { topicById, topicIdByThreadId, topicsByProjectId };
}

/** The thread's topic, when it still belongs to the thread's project. */
export function threadTopicOf(
  index: ThreadTopicIndex,
  thread: { readonly id: ThreadId; readonly projectId: ProjectId },
): ThreadTopic | null {
  const topicId = index.topicIdByThreadId.get(thread.id);
  const topic = topicId === undefined ? undefined : index.topicById.get(topicId);
  return topic !== undefined && topic.projectId === thread.projectId ? topic : null;
}

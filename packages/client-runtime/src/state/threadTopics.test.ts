import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  ThreadTopicId,
  type ThreadTopicsSnapshot,
} from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import { AsyncResult } from "effect/reactivity";

import {
  ThreadTopicsCacheStore,
  threadTopicsProgress,
  withCachedThreadTopics,
} from "./threadTopics.ts";

const environmentId = EnvironmentId.make("ssh-host");

function snapshot(title: string): ThreadTopicsSnapshot {
  const topicId = ThreadTopicId.make("topic-1");
  return {
    topics: [
      {
        id: topicId,
        projectId: ProjectId.make("project-1"),
        title,
        orderKey: "a0",
        color: null,
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
      },
    ],
    memberships: [{ threadId: ThreadId.make("thread-1"), topicId }],
  };
}

function store(
  records = new Map<string, string>(),
  options: {
    readonly beforeLoad?: Effect.Effect<void>;
    readonly afterLoad?: Effect.Effect<void>;
  } = {},
) {
  return {
    load: (environmentId: EnvironmentId) =>
      (options.beforeLoad ?? Effect.void).pipe(
        Effect.andThen(Effect.sync(() => Option.fromUndefinedOr(records.get(environmentId)))),
        Effect.tap(() => options.afterLoad ?? Effect.void),
      ),
    save: (environmentId: EnvironmentId, payload: string) =>
      Effect.sync(() => {
        records.set(environmentId, payload);
      }),
  };
}

const offline = withCachedThreadTopics(environmentId, Stream.never).pipe(Stream.take(1));

describe("withCachedThreadTopics", () => {
  it.effect("shows the last server snapshot before the environment connects", () =>
    Effect.gen(function* () {
      yield* Stream.runDrain(withCachedThreadTopics(environmentId, Stream.make(snapshot("Old"))));
      expect(yield* Stream.runCollect(offline)).toEqual([
        { snapshot: snapshot("Old"), cached: true },
      ]);

      yield* Stream.runDrain(
        withCachedThreadTopics(environmentId, Stream.make(snapshot("New"), snapshot("Newer"))),
      );
      expect(yield* Stream.runCollect(offline)).toEqual([
        { snapshot: snapshot("Newer"), cached: true },
      ]);
    }).pipe(Effect.provideService(ThreadTopicsCacheStore, store())),
  );

  it.effect("drops a cached snapshot read after the server's first one", () =>
    Effect.gen(function* () {
      const serverAnswered = yield* Deferred.make<void>();
      const cacheRead = yield* Deferred.make<void>();
      const live = Stream.make(snapshot("New")).pipe(
        Stream.concat(
          Stream.fromEffect(
            Deferred.succeed(serverAnswered, undefined).pipe(
              Effect.andThen(Deferred.await(cacheRead)),
              Effect.as(snapshot("Newer")),
            ),
          ),
        ),
      );
      const values = yield* Stream.runCollect(
        withCachedThreadTopics(environmentId, live).pipe(Stream.take(2)),
      ).pipe(
        Effect.provideService(
          ThreadTopicsCacheStore,
          store(new Map([[environmentId, JSON.stringify(snapshot("Old"))]]), {
            beforeLoad: Deferred.await(serverAnswered),
            afterLoad: Deferred.succeed(cacheRead, undefined).pipe(Effect.asVoid),
          }),
        ),
      );
      expect(values).toEqual([
        { snapshot: snapshot("New"), cached: false },
        { snapshot: snapshot("Newer"), cached: false },
      ]);
    }),
  );

  it.effect.each([
    { when: "nothing is cached", cache: store() },
    {
      when: "the cached snapshot is unreadable",
      cache: store(new Map([[environmentId, '{"topics":42}']])),
    },
    { when: "the cache read hangs", cache: store(new Map(), { beforeLoad: Effect.never }) },
  ])("passes server snapshots through when $when", ({ cache }) =>
    Effect.gen(function* () {
      const values = yield* Stream.runCollect(
        withCachedThreadTopics(environmentId, Stream.make(snapshot("Live"))).pipe(Stream.take(1)),
      );
      expect(values).toEqual([{ snapshot: snapshot("Live"), cached: false }]);
    }).pipe(Effect.provideService(ThreadTopicsCacheStore, cache)),
  );
});

describe("threadTopicsProgress", () => {
  const cached = AsyncResult.success(
    { snapshot: snapshot("Cached"), cached: true },
    { timestamp: 0 },
  );
  const live = AsyncResult.success({ snapshot: snapshot("Live"), cached: false }, { timestamp: 0 });
  it.each([
    { state: "nothing yet", result: AsyncResult.initial(), loaded: false, answered: false },
    { state: "a cached snapshot", result: cached, loaded: true, answered: false },
    { state: "a server snapshot", result: live, loaded: true, answered: true },
    {
      state: "a server error after a cached snapshot",
      result: AsyncResult.fail("unavailable", { previousSuccess: Option.some(cached) }),
      loaded: true,
      answered: true,
    },
    {
      state: "a server error with nothing to show",
      result: AsyncResult.fail("unavailable"),
      loaded: false,
      answered: true,
    },
  ])("with $state", ({ result, loaded, answered }) => {
    expect(threadTopicsProgress(result)).toEqual({ loaded, answered });
  });
});

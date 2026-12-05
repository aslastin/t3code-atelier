import { describe, expect, it } from "@effect/vitest";
import {
  EnvironmentId,
  ProjectId,
  ThreadId,
  ThreadTopicId,
  type ThreadTopicsSnapshot,
} from "@t3tools/contracts";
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
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
      },
    ],
    memberships: [{ threadId: ThreadId.make("thread-1"), topicId }],
  };
}

function store(records = new Map<string, string>()) {
  return {
    load: (environmentId: EnvironmentId) =>
      Effect.sync(() => Option.fromUndefinedOr(records.get(environmentId))),
    save: (environmentId: EnvironmentId, payload: string) =>
      Effect.sync(() => {
        records.set(environmentId, payload);
      }),
  };
}

describe("withCachedThreadTopics", () => {
  it.effect("shows the last server snapshot before the environment connects", () =>
    Effect.gen(function* () {
      yield* Stream.runDrain(withCachedThreadTopics(environmentId, Stream.make(snapshot("Old"))));
      const offline = yield* Stream.runCollect(
        withCachedThreadTopics(environmentId, Stream.never).pipe(Stream.take(1)),
      );
      expect(offline).toEqual([{ snapshot: snapshot("Old"), cached: true }]);

      const online = yield* Stream.runCollect(
        withCachedThreadTopics(environmentId, Stream.make(snapshot("New"))),
      );
      expect(online).toEqual([
        { snapshot: snapshot("Old"), cached: true },
        { snapshot: snapshot("New"), cached: false },
      ]);
      const next = yield* Stream.runCollect(
        withCachedThreadTopics(environmentId, Stream.never).pipe(Stream.take(1)),
      );
      expect(next).toEqual([{ snapshot: snapshot("New"), cached: true }]);
    }).pipe(Effect.provideService(ThreadTopicsCacheStore, store())),
  );

  it.effect.each([
    { when: "nothing is cached", records: new Map<string, string>() },
    {
      when: "the cached snapshot is unreadable",
      records: new Map<string, string>([[environmentId, '{"topics":42}']]),
    },
  ])("passes server snapshots through when $when", ({ records }) =>
    Effect.gen(function* () {
      const values = yield* Stream.runCollect(
        withCachedThreadTopics(environmentId, Stream.make(snapshot("Live"))),
      );
      expect(values).toEqual([{ snapshot: snapshot("Live"), cached: false }]);
    }).pipe(Effect.provideService(ThreadTopicsCacheStore, store(records))),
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

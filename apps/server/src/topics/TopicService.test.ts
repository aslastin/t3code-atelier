import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { assert, describe, it } from "@effect/vitest";
import { ProjectId, ThreadId, ThreadTopicId, type ThreadTopicsSnapshot } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as TopicService from "./TopicService.ts";

const projectA = ProjectId.make("project-a");
const projectB = ProjectId.make("project-b");
const thread = (id: string) => ThreadId.make(id);
const topicId = (id: string) => ThreadTopicId.make(id);

const insertThread = Effect.fn("test.insertThread")(function* (id: string, projectId: ProjectId) {
  const sql = yield* SqlClient.SqlClient;
  const createdAt = "2026-01-01T00:00:00.000Z";
  yield* sql`
    INSERT INTO orchestration_v2_projection_threads (
      thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
      created_at, updated_at, payload_json
    ) VALUES (
      ${id}, ${projectId}, ${id}, 'codex', 'full-access', 'default',
      ${createdAt}, ${createdAt}, '{}'
    )
  `;
});

const deleteThread = Effect.fn("test.deleteThread")(function* (id: string) {
  const sql = yield* SqlClient.SqlClient;
  yield* sql`
    UPDATE orchestration_v2_projection_threads
    SET deleted_at = '2026-01-02T00:00:00.000Z' WHERE thread_id = ${id}
  `;
});

const insertProject = Effect.fn("test.insertProject")(function* (id: ProjectId) {
  const sql = yield* SqlClient.SqlClient;
  const createdAt = "2026-01-01T00:00:00.000Z";
  yield* sql`
    INSERT INTO projection_projects (
      project_id, title, workspace_root, scripts_json, created_at, updated_at
    ) VALUES (${id}, ${id}, ${`/work/${id}`}, '[]', ${createdAt}, ${createdAt})
  `;
});

const seed = Effect.gen(function* () {
  yield* insertProject(projectA);
  yield* insertProject(projectB);
  for (const id of ["a1", "a2", "a3"]) yield* insertThread(id, projectA);
  yield* insertThread("b1", projectB);
});

const membersOf = (snapshot: ThreadTopicsSnapshot, id: string) =>
  snapshot.memberships
    .filter((membership) => membership.topicId === id)
    .map((membership) => membership.threadId)
    .toSorted();

const titlesInOrder = (snapshot: ThreadTopicsSnapshot, projectId: ProjectId) =>
  snapshot.topics.filter((topic) => topic.projectId === projectId).map((topic) => topic.title);

const withService = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.provide(TopicService.layer));

// Each case gets its own in-memory database.
const withDatabase = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.provide(Layer.merge(SqlitePersistence.layerMemory, NodeCrypto.layer)));

describe("TopicService", () => {
  it.effect("creates, renames, reorders, reassigns and disbands topics", () =>
    withDatabase(
      withService(
        Effect.gen(function* () {
          yield* seed;
          const topics = yield* TopicService.TopicService;

          yield* topics.mutate({
            type: "topic.create",
            topicId: topicId("t1"),
            projectId: projectA,
            title: "Auth",
            threadIds: [thread("a1"), thread("a2")],
          });
          yield* topics.mutate({
            type: "topic.create",
            topicId: topicId("t2"),
            projectId: projectA,
            title: "Billing",
            threadIds: [thread("a3")],
          });
          let snapshot = yield* topics.snapshot;
          assert.deepStrictEqual(titlesInOrder(snapshot, projectA), ["Auth", "Billing"]);
          assert.deepStrictEqual(membersOf(snapshot, "t1"), ["a1", "a2"]);

          yield* topics.mutate({ type: "topic.rename", topicId: topicId("t1"), title: "Login" });
          yield* topics.mutate({
            type: "topic.reorder",
            topicId: topicId("t2"),
            afterTopicId: null,
          });
          snapshot = yield* topics.snapshot;
          assert.deepStrictEqual(titlesInOrder(snapshot, projectA), ["Billing", "Login"]);
          // Agents find topics by name, so one project never has two of a name.
          const duplicate = yield* Effect.exit(
            topics.mutate({ type: "topic.rename", topicId: topicId("t2"), title: "Login" }),
          );
          assert.isTrue(Exit.isFailure(duplicate));

          yield* topics.mutate({
            type: "topic.assign",
            threadIds: [thread("a2")],
            topicId: topicId("t2"),
          });
          yield* topics.mutate({ type: "topic.assign", threadIds: [thread("a1")], topicId: null });
          snapshot = yield* topics.snapshot;
          assert.deepStrictEqual(membersOf(snapshot, "t1"), []);
          assert.deepStrictEqual(membersOf(snapshot, "t2"), ["a2", "a3"]);

          const disbanded = snapshot.topics.find((topic) => topic.id === "t2")!;
          yield* topics.mutate({ type: "topic.disband", topicId: topicId("t2") });
          snapshot = yield* topics.snapshot;
          assert.deepStrictEqual(titlesInOrder(snapshot, projectA), ["Login"]);
          assert.deepStrictEqual(snapshot.memberships, []);

          // Undo of a disband recreates the topic in its old place, without threads deleted since.
          yield* deleteThread("a3");
          yield* topics.mutate({
            type: "topic.create",
            topicId: topicId("t2"),
            projectId: projectA,
            title: "Billing",
            threadIds: [thread("a2"), thread("a3")],
            orderKey: disbanded.orderKey,
          });
          snapshot = yield* topics.snapshot;
          assert.deepStrictEqual(titlesInOrder(snapshot, projectA), ["Billing", "Login"]);
          assert.deepStrictEqual(membersOf(snapshot, "t2"), ["a2"]);

          // A key that leaves no room after it is not taken; the topic goes last.
          yield* topics.mutate({
            type: "topic.create",
            topicId: topicId("t3"),
            projectId: projectA,
            title: "Ops",
            threadIds: [thread("a1")],
            orderKey: "z!",
          });
          yield* topics.mutate({
            type: "topic.reorder",
            topicId: topicId("t2"),
            afterTopicId: topicId("t3"),
          });
          snapshot = yield* topics.snapshot;
          assert.deepStrictEqual(titlesInOrder(snapshot, projectA), ["Login", "Ops", "Billing"]);

          // An empty key would sort before every other; it goes last instead.
          yield* insertThread("a5", projectA);
          yield* topics.mutate({
            type: "topic.create",
            topicId: topicId("t4"),
            projectId: projectA,
            title: "Infra",
            threadIds: [thread("a5")],
            orderKey: "",
          });
          snapshot = yield* topics.snapshot;
          assert.deepStrictEqual(titlesInOrder(snapshot, projectA), [
            "Login",
            "Ops",
            "Billing",
            "Infra",
          ]);

          // Undo of a disband leaves a thread filed under another topic since where it is,
          // whatever the client last saw.
          yield* topics.mutate({ type: "topic.disband", topicId: topicId("t4") });
          yield* topics.mutate({
            type: "topic.assign",
            threadIds: [thread("a5")],
            topicId: topicId("t3"),
          });
          yield* insertThread("a6", projectA);
          yield* topics.mutate({
            type: "topic.create",
            topicId: topicId("t4"),
            projectId: projectA,
            title: "Infra",
            threadIds: [thread("a5"), thread("a6")],
            restore: true,
          });
          snapshot = yield* topics.snapshot;
          assert.deepStrictEqual(membersOf(snapshot, "t4"), ["a6"]);
          assert.deepStrictEqual(membersOf(snapshot, "t3"), ["a1", "a5"]);

          // Topics outlive their threads, so Undo brings back a disbanded empty topic too,
          // even when the client still lists a thread that moved to another project since.
          const sql = yield* SqlClient.SqlClient;
          yield* sql`
            UPDATE orchestration_v2_projection_threads SET project_id = ${projectB}
            WHERE thread_id = 'a6'
          `;
          const emptied = (yield* topics.snapshot).topics.find((topic) => topic.id === "t4")!;
          yield* topics.mutate({ type: "topic.disband", topicId: topicId("t4") });
          yield* topics.mutate({
            type: "topic.create",
            topicId: topicId("t4"),
            projectId: projectA,
            title: "Infra",
            threadIds: [thread("a6")],
            orderKey: emptied.orderKey,
            restore: true,
          });
          snapshot = yield* topics.snapshot;
          assert.deepStrictEqual(titlesInOrder(snapshot, projectA), [
            "Login",
            "Ops",
            "Billing",
            "Infra",
          ]);
          assert.deepStrictEqual(membersOf(snapshot, "t4"), []);
        }),
      ),
    ),
  );

  it.effect(
    "keeps a topic's color through a disband's Undo, and adds the column to old tables",
    () =>
      withDatabase(
        Effect.gen(function* () {
          yield* seed;
          const sql = yield* SqlClient.SqlClient;
          // The table as builds before topic colors made it.
          yield* sql`
          CREATE TABLE atelier_thread_topics (
            id TEXT PRIMARY KEY,
            project_id TEXT NOT NULL,
            title TEXT NOT NULL,
            order_key TEXT NOT NULL,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
          )
        `;
          yield* sql`
          INSERT INTO atelier_thread_topics (id, project_id, title, order_key, created_at, updated_at)
          VALUES ('old', ${projectA}, 'Old', 'a0', '2026-01-01T00:00:00.000Z', '2026-01-01T00:00:00.000Z')
        `;
          yield* withService(
            Effect.gen(function* () {
              const topics = yield* TopicService.TopicService;
              const colorOf = (snapshot: ThreadTopicsSnapshot, id: string) =>
                snapshot.topics.find((topic) => topic.id === id)?.color;
              assert.strictEqual(colorOf(yield* topics.snapshot, "old"), null);

              yield* topics.mutate({
                type: "topic.setColor",
                topicId: topicId("old"),
                color: "rose",
              });
              const colored = (yield* topics.snapshot).topics.find((topic) => topic.id === "old")!;
              assert.strictEqual(colored.color, "rose");

              yield* topics.mutate({ type: "topic.disband", topicId: topicId("old") });
              yield* topics.mutate({
                type: "topic.create",
                topicId: topicId("old"),
                projectId: projectA,
                title: colored.title,
                threadIds: [],
                orderKey: colored.orderKey,
                restore: true,
                color: colored.color,
              });
              assert.strictEqual(colorOf(yield* topics.snapshot, "old"), "rose");

              yield* topics.mutate({
                type: "topic.setColor",
                topicId: topicId("old"),
                color: null,
              });
              assert.strictEqual(colorOf(yield* topics.snapshot, "old"), null);
              const missing = yield* Effect.exit(
                topics.mutate({ type: "topic.setColor", topicId: topicId("gone"), color: "red" }),
              );
              assert.isTrue(Exit.isFailure(missing));
            }),
          );
        }),
      ),
  );

  it.effect("refuses threads of another project", () =>
    withDatabase(
      withService(
        Effect.gen(function* () {
          yield* seed;
          const topics = yield* TopicService.TopicService;
          const created = yield* Effect.exit(
            topics.mutate({
              type: "topic.create",
              topicId: topicId("t1"),
              projectId: projectA,
              title: "Auth",
              threadIds: [thread("a1"), thread("b1")],
            }),
          );
          assert.isTrue(Exit.isFailure(created));
          assert.deepStrictEqual((yield* topics.snapshot).topics, []);

          yield* topics.mutate({
            type: "topic.create",
            topicId: topicId("t1"),
            projectId: projectA,
            title: "Auth",
            threadIds: [thread("a1")],
          });
          const moved = yield* Effect.exit(
            topics.mutate({
              type: "topic.assign",
              threadIds: [thread("b1")],
              topicId: topicId("t1"),
            }),
          );
          assert.isTrue(Exit.isFailure(moved));
          assert.deepStrictEqual(membersOf(yield* topics.snapshot, "t1"), ["a1"]);

          const missing = yield* Effect.exit(
            topics.assignByTitle({ threadId: thread("nope"), title: null }),
          );
          assert.isTrue(Exit.isFailure(missing));
        }),
      ),
    ),
  );

  it.effect("creates a topic before its threads, for a project that still exists", () =>
    withDatabase(
      withService(
        Effect.gen(function* () {
          yield* seed;
          const topics = yield* TopicService.TopicService;
          yield* topics.mutate({
            type: "topic.create",
            topicId: topicId("t1"),
            projectId: projectA,
            title: "Auth",
            threadIds: [thread("a1")],
          });
          yield* topics.mutate({
            type: "topic.create",
            topicId: topicId("t2"),
            projectId: projectA,
            title: "Later",
            threadIds: [],
          });
          const snapshot = yield* topics.snapshot;
          assert.deepStrictEqual(titlesInOrder(snapshot, projectA), ["Auth", "Later"]);
          assert.deepStrictEqual(membersOf(snapshot, "t2"), []);

          const duplicate = yield* Effect.exit(
            topics.mutate({
              type: "topic.create",
              topicId: topicId("t3"),
              projectId: projectA,
              title: "Later",
              threadIds: [],
            }),
          );
          assert.isTrue(Exit.isFailure(duplicate));
          // Threads asked for that are all gone do not leave an empty topic behind.
          const gone = yield* Effect.exit(
            topics.mutate({
              type: "topic.create",
              topicId: topicId("t4"),
              projectId: projectA,
              title: "Gone",
              threadIds: [thread("nope")],
            }),
          );
          assert.isTrue(Exit.isFailure(gone));

          const sql = yield* SqlClient.SqlClient;
          yield* sql`
            UPDATE projection_projects SET deleted_at = '2026-01-02T00:00:00.000Z'
            WHERE project_id = ${projectB}
          `;
          const deleted = yield* Effect.exit(
            topics.mutate({
              type: "topic.create",
              topicId: topicId("t5"),
              projectId: projectB,
              title: "Styles",
              threadIds: [],
            }),
          );
          assert.isTrue(Exit.isFailure(deleted));
          assert.deepStrictEqual(titlesInOrder(yield* topics.snapshot, projectA), [
            "Auth",
            "Later",
          ]);
          assert.deepStrictEqual(titlesInOrder(yield* topics.snapshot, projectB), []);
        }),
      ),
    ),
  );

  it.effect("drops memberships of deleted threads, and keeps the topics they emptied", () =>
    withDatabase(
      Effect.gen(function* () {
        yield* seed;
        yield* withService(
          Effect.gen(function* () {
            const topics = yield* TopicService.TopicService;
            yield* topics.mutate({
              type: "topic.create",
              topicId: topicId("t1"),
              projectId: projectA,
              title: "Auth",
              threadIds: [thread("a1"), thread("a2")],
            });
            yield* topics.mutate({
              type: "topic.create",
              topicId: topicId("t2"),
              projectId: projectA,
              title: "Gone",
              threadIds: [thread("a3")],
            });
            yield* insertThread("a4", projectA);
            yield* topics.mutate({
              type: "topic.create",
              topicId: topicId("t3"),
              projectId: projectA,
              title: "Emptied",
              threadIds: [thread("a4")],
            });
            yield* topics.mutate({
              type: "topic.assign",
              threadIds: [thread("a4")],
              topicId: null,
            });
            yield* deleteThread("a1");
            yield* deleteThread("a3");
            assert.deepStrictEqual(membersOf(yield* topics.snapshot, "t1"), ["a2"]);
          }),
        );
        // The next start removes the rows; topics stay until the user disbands them.
        yield* withService(Effect.void);
        const sql = yield* SqlClient.SqlClient;
        const members = yield* sql<{ readonly threadId: string }>`
        SELECT thread_id AS "threadId" FROM atelier_thread_topic_members ORDER BY thread_id
      `;
        assert.deepStrictEqual(
          members.map((row) => row.threadId),
          ["a2"],
        );
        const topicRows = yield* sql<{ readonly id: string }>`SELECT id FROM atelier_thread_topics`;
        assert.deepStrictEqual(topicRows.map((row) => row.id).toSorted(), ["t1", "t2", "t3"]);
      }),
    ),
  );

  it.effect("deletes the topics of a removed project, now or at the next start", () =>
    withDatabase(
      Effect.gen(function* () {
        yield* seed;
        const sql = yield* SqlClient.SqlClient;
        yield* withService(
          Effect.gen(function* () {
            const topics = yield* TopicService.TopicService;
            yield* topics.mutate({
              type: "topic.create",
              topicId: topicId("t1"),
              projectId: projectA,
              title: "Auth",
              threadIds: [thread("a1")],
            });
            yield* topics.mutate({
              type: "topic.create",
              topicId: topicId("t2"),
              projectId: projectA,
              title: "Billing",
              threadIds: [thread("a2")],
            });
            yield* topics.mutate({
              type: "topic.create",
              topicId: topicId("t3"),
              projectId: projectB,
              title: "Styles",
              threadIds: [thread("b1")],
            });
            assert.deepStrictEqual([...(yield* topics.countByProject)].toSorted(), [
              [projectA, 2],
              [projectB, 1],
            ]);

            yield* topics.deleteProjectTopics(projectA);
            const snapshot = yield* topics.snapshot;
            assert.deepStrictEqual(titlesInOrder(snapshot, projectA), []);
            assert.deepStrictEqual(titlesInOrder(snapshot, projectB), ["Styles"]);
            assert.deepStrictEqual(membersOf(snapshot, "t3"), ["b1"]);
            const members = yield* sql<{ readonly threadId: string }>`
              SELECT thread_id AS "threadId" FROM atelier_thread_topic_members
            `;
            assert.deepStrictEqual(
              members.map((row) => row.threadId),
              ["b1"],
            );
          }),
        );
        // A project removed while the service was not running loses its topics at the next start.
        yield* sql`
          UPDATE projection_projects SET deleted_at = '2026-01-02T00:00:00.000Z'
          WHERE project_id = ${projectB}
        `;
        yield* withService(
          Effect.gen(function* () {
            assert.deepStrictEqual((yield* (yield* TopicService.TopicService).snapshot).topics, []);
          }),
        );
        const members = yield* sql`SELECT thread_id FROM atelier_thread_topic_members`;
        assert.deepStrictEqual(members, []);
      }),
    ),
  );

  it.effect("files launched threads by title or by their launching thread", () =>
    withDatabase(
      withService(
        Effect.gen(function* () {
          yield* seed;
          const topics = yield* TopicService.TopicService;

          yield* topics.assignByTitle({ threadId: thread("a1"), title: "Auth" });
          yield* topics.placeLaunchedThread({
            threadId: thread("a2"),
            sourceThreadId: thread("a1"),
          });
          // Another project's thread does not follow its launcher into the topic.
          yield* topics.placeLaunchedThread({
            threadId: thread("b1"),
            sourceThreadId: thread("a1"),
          });
          // An explicit null keeps the thread out of topics.
          yield* topics.placeLaunchedThread({
            threadId: thread("a3"),
            sourceThreadId: thread("a1"),
            topic: null,
          });
          let snapshot = yield* topics.snapshot;
          assert.strictEqual(snapshot.topics.length, 1);
          const auth = snapshot.topics[0]!;
          assert.deepStrictEqual(membersOf(snapshot, auth.id), ["a1", "a2"]);

          yield* topics.placeLaunchedThread({
            threadId: thread("a3"),
            sourceThreadId: thread("a1"),
            topic: "Auth",
          });
          snapshot = yield* topics.snapshot;
          assert.strictEqual(snapshot.topics.length, 1);
          assert.deepStrictEqual(membersOf(snapshot, auth.id), ["a1", "a2", "a3"]);

          const titles = yield* topics.titlesByThread([thread("a1"), thread("b1")]);
          assert.deepStrictEqual([...titles], [[thread("a1"), "Auth"]]);

          // A replayed launch leaves a thread that was filed elsewhere since where it is.
          yield* topics.placeLaunchedThread({ threadId: thread("a3"), topic: "Billing" });
          assert.deepStrictEqual(
            (yield* topics.titlesByThread([thread("a3")])).get(thread("a3")),
            "Auth",
          );

          // A launcher that moved to another project no longer passes on its old topic.
          const sql = yield* SqlClient.SqlClient;
          yield* sql`
            UPDATE orchestration_v2_projection_threads SET project_id = ${projectB}
            WHERE thread_id = 'a1'
          `;
          yield* insertThread("a4", projectA);
          yield* topics.placeLaunchedThread({
            threadId: thread("a4"),
            sourceThreadId: thread("a1"),
          });
          assert.isFalse((yield* topics.titlesByThread([thread("a4")])).has(thread("a4")));

          // A thread made before the call is a replay, which keeps where it was filed since,
          // including out of every topic.
          yield* topics.placeLaunchedThread({
            threadId: thread("a4"),
            topic: "Auth",
            createdSince: "2026-06-01T00:00:00.000Z",
          });
          assert.isFalse((yield* topics.titlesByThread([thread("a4")])).has(thread("a4")));
          yield* topics.placeLaunchedThread({
            threadId: thread("a4"),
            topic: "Auth",
            createdSince: "2025-12-31T00:00:00.000Z",
          });
          assert.strictEqual(
            (yield* topics.titlesByThread([thread("a4")])).get(thread("a4")),
            "Auth",
          );
        }),
      ),
    ),
  );
});

import { indexThreadTopics } from "@t3tools/client-runtime/state/thread-topics";
import { EnvironmentId, ProjectId, ThreadId, ThreadTopicId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { projectTopicGroups } from "./ProjectTopicsSettings.logic";

const local = EnvironmentId.make("local");
const remote = EnvironmentId.make("remote");
const old = EnvironmentId.make("old-server");
const project = ProjectId.make("project-local");
const otherCheckout = ProjectId.make("project-other");
const remoteProject = ProjectId.make("project-remote");

const topic = (id: string, orderKey: string, projectId = project) => ({
  id: ThreadTopicId.make(id),
  projectId,
  title: id,
  orderKey,
  color: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  updatedAt: "2026-01-01T00:00:00.000Z",
});
const member = (threadId: string, topicId: string) => ({
  threadId: ThreadId.make(threadId),
  topicId: ThreadTopicId.make(topicId),
});
const shell = (
  id: string,
  overrides: Partial<{
    projectId: ProjectId;
    settledOverride: "settled" | "active" | null;
  }> = {},
) => ({
  environmentId: local,
  id: ThreadId.make(id),
  projectId: project,
  archivedAt: null,
  settledOverride: null,
  ...overrides,
});

describe("projectTopicGroups", () => {
  it("groups by environment, primary first, and counts what the boring sidebar hides", () => {
    const indexes = new Map([
      [
        remote,
        indexThreadTopics({
          topics: [topic("benchmarks", "a", remoteProject)],
          memberships: [],
        }),
      ],
      [
        local,
        indexThreadTopics({
          topics: [
            topic("auth", "b"),
            topic("payments", "a"),
            topic("empty", "c"),
            topic("settled", "d"),
            topic("checkout-b", "bb", otherCheckout),
          ],
          memberships: [
            member("active", "payments"),
            member("settled-one", "payments"),
            member("archived", "auth"),
            member("settled-two", "settled"),
            // Older settled threads have no shell on the client.
            member("unloaded", "settled"),
            // Left the project; the next snapshot drops the membership.
            member("moved", "auth"),
            member("moved-away", "auth"),
            member("deleted", "auth"),
          ],
        }),
      ],
    ]);
    const groups = projectTopicGroups({
      members: [
        { environmentId: remote, id: remoteProject },
        { environmentId: old, id: project },
        { environmentId: local, id: project },
        { environmentId: local, id: otherCheckout },
      ],
      indexes,
      threads: [
        shell("active"),
        shell("settled-one", { settledOverride: "settled" }),
        shell("settled-two", { settledOverride: "settled" }),
        shell("moved", { projectId: otherCheckout }),
      ],
      findShell: (_environmentId, threadId) =>
        threadId === "moved-away"
          ? shell("moved-away", { projectId: ProjectId.make("elsewhere") })
          : null,
      primaryEnvironmentId: local,
      // Archived and deleted threads have no shell either.
      goneThreadKeys: new Set([`${local}:archived`, `${local}:deleted`]),
    });

    // An environment whose server does not serve topics has no group.
    expect(
      groups.map((group) => [group.environmentId, group.projectId, group.hasUnloadedMembers]),
    ).toEqual([
      [local, project, true],
      [remote, remoteProject, false],
    ]);
    expect(groups[0]!.topics.map((row) => [row.topic.id, row.threadCount, row.allSettled])).toEqual(
      [
        ["payments", 2, false],
        ["auth", 0, false],
        ["checkout-b", 0, false],
        ["empty", 0, false],
        ["settled", 2, true],
      ],
    );
  });
});

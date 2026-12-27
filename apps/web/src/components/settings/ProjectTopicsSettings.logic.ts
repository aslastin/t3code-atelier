import {
  compareThreadTopics,
  type ThreadTopicIndex,
} from "@t3tools/client-runtime/state/thread-topics";
import type {
  EnvironmentId,
  ProjectId,
  ThreadId,
  ThreadTopic,
  ThreadTopicId,
} from "@t3tools/contracts";

// Atelier fork: a project's topics on its settings page, one group per environment.

export interface ProjectTopicRow {
  readonly topic: ThreadTopic;
  /** Threads filed under the topic, archived ones aside. */
  readonly threadCount: number;
  /** None of them is active, so the boring sidebar hides the topic. */
  readonly allSettled: boolean;
}

export interface ProjectTopicGroup {
  readonly environmentId: EnvironmentId;
  /** Where New topic files a topic: the group's first project in this environment. */
  readonly projectId: ProjectId;
  readonly topics: readonly ProjectTopicRow[];
  /** Some member threads have no shell: archived, or settled long ago. */
  readonly hasUnloadedMembers: boolean;
}

interface TopicThreadShell {
  readonly environmentId: EnvironmentId;
  readonly id: ThreadId;
  readonly projectId: ProjectId;
  readonly archivedAt: string | null;
  readonly settledOverride: "settled" | "active" | null;
}

/**
 * Groups the topics of a project's checkouts by environment, the primary one first and the rest
 * in member order, leaving out environments that serve no topics. Topics keep the sidebar's order.
 * Shells leave out archived, deleted and older settled threads, so a member thread without a shell
 * counts as settled unless `goneThreadKeys` names it.
 */
export function projectTopicGroups(input: {
  readonly members: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly id: ProjectId;
  }>;
  readonly indexes: ReadonlyMap<EnvironmentId, ThreadTopicIndex>;
  /** The members' projects' thread shells. */
  readonly threads: ReadonlyArray<TopicThreadShell>;
  /** Any other shell, such as a member thread's that moved to another project. */
  readonly findShell: (environmentId: EnvironmentId, threadId: ThreadId) => TopicThreadShell | null;
  readonly primaryEnvironmentId: EnvironmentId | null;
  /**
   * Archived or deleted threads, by `environmentId:threadId`. Their memberships stay until
   * unarchived, or until the next topic snapshot.
   */
  readonly goneThreadKeys: ReadonlySet<string>;
}): ProjectTopicGroup[] {
  const projectIdsByEnvironment = new Map<EnvironmentId, ProjectId[]>();
  const members = input.members.toSorted(
    (left, right) =>
      Number(right.environmentId === input.primaryEnvironmentId) -
      Number(left.environmentId === input.primaryEnvironmentId),
  );
  for (const member of members) {
    if (!input.indexes.has(member.environmentId)) continue;
    const projectIds = projectIdsByEnvironment.get(member.environmentId);
    if (projectIds === undefined) projectIdsByEnvironment.set(member.environmentId, [member.id]);
    else if (!projectIds.includes(member.id)) projectIds.push(member.id);
  }
  const shellByKey = new Map(
    input.threads.map((thread) => [`${thread.environmentId}:${thread.id}`, thread]),
  );
  return Array.from(projectIdsByEnvironment, ([environmentId, projectIds]) => {
    const index = input.indexes.get(environmentId)!;
    const topics = projectIds
      .flatMap((projectId) => index.topicsByProjectId.get(projectId) ?? [])
      .toSorted(compareThreadTopics);
    const tallies = new Map<ThreadTopicId, { count: number; active: number }>(
      topics.map((topic) => [topic.id, { count: 0, active: 0 }]),
    );
    let hasUnloadedMembers = false;
    for (const [threadId, topicId] of index.topicIdByThreadId) {
      const tally = tallies.get(topicId);
      if (tally === undefined) continue;
      const key = `${environmentId}:${threadId}`;
      const shell = shellByKey.get(key) ?? input.findShell(environmentId, threadId);
      if (shell === null) {
        hasUnloadedMembers = true;
        if (input.goneThreadKeys.has(key)) continue;
      } else {
        // A thread that left the project keeps a stale membership until the next snapshot.
        if (shell.projectId !== index.topicById.get(topicId)?.projectId) continue;
        if (shell.archivedAt !== null) continue;
        if (shell.settledOverride !== "settled") tally.active += 1;
      }
      tally.count += 1;
    }
    return {
      environmentId,
      projectId: projectIds[0]!,
      topics: topics.map((topic) => {
        const tally = tallies.get(topic.id)!;
        return {
          topic,
          threadCount: tally.count,
          allSettled: tally.count > 0 && tally.active === 0,
        };
      }),
      hasUnloadedMembers,
    };
  });
}

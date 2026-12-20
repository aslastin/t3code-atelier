import {
  EMPTY_THREAD_TOPIC_INDEX,
  threadTopicOf,
} from "@t3tools/client-runtime/state/thread-topics";
import {
  AuthOrchestrationOperateScope,
  type ContextMenuItem,
  type EnvironmentId,
  type ProjectId,
  type ThreadId,
  ThreadTopicId,
} from "@t3tools/contracts";
import { msg } from "gt-react";

import { sharedTopicProject } from "../components/Sidebar.topics.logic";
import { requestTopicName } from "../components/TopicNameDialog";
import { m } from "../i18n/messages";
import { assignThreadsToTopic, mutateTopics } from "../lib/threadTopicActions";
import { randomUUID } from "../lib/utils";
import { readEnvironmentScope } from "../state/session";
import { useThreadTopicIndexes } from "../state/threadTopics";

// Atelier fork: "Move to topic" in thread menus: the sidebar, the chat header and the palette.

interface TopicThread {
  readonly environmentId: EnvironmentId;
  readonly id: ThreadId;
  readonly projectId: ProjectId;
}

export type TopicMenuId = `topic:${string}`;

const MOVE_TO_TOPIC_ID = "topic:move";
export const NEW_TOPIC_ID = "topic:new";
export const REMOVE_FROM_TOPIC_ID = "topic:remove";
const ASSIGN_PREFIX = "topic:assign:";

export function isTopicMenuId(id: string): id is TopicMenuId {
  return id.startsWith("topic:");
}

/** The topic a "Move to topic" item moves threads to; null for any other item. */
export function topicIdOfMenuId(id: string): ThreadTopicId | null {
  return id.startsWith(ASSIGN_PREFIX) ? ThreadTopicId.make(id.slice(ASSIGN_PREFIX.length)) : null;
}

/** Inserts topic items before the item with `beforeId`, or at the end. */
export function withTopicMenuItems<T extends string>(
  items: ReadonlyArray<ContextMenuItem<T>>,
  topicItems: ReadonlyArray<ContextMenuItem<TopicMenuId>>,
  beforeId: T,
): ReadonlyArray<ContextMenuItem<T | TopicMenuId>> {
  if (topicItems.length === 0) return items;
  const index = items.findIndex((item) => item.id === beforeId);
  if (index === -1) return [...items, ...topicItems];
  return [...items.slice(0, index), ...topicItems, ...items.slice(index)];
}

async function createTopicFromThreads(threads: readonly TopicThread[], onCommit: () => void) {
  const project = sharedTopicProject(threads);
  if (project === null) return;
  const title = await requestTopicName();
  if (title === null) return;
  onCommit();
  await mutateTopics(
    project.environmentId,
    {
      type: "topic.create",
      topicId: ThreadTopicId.make(randomUUID()),
      projectId: project.projectId,
      title,
      threadIds: threads.map((thread) => thread.id),
    },
    m(msg("Could not create topic")),
  );
}

/** Runs a "Move to topic" choice; `onCommit` runs once it is confirmed, not when cancelled. */
export async function runThreadTopicMenuAction(
  id: TopicMenuId,
  threads: readonly TopicThread[],
  onCommit: () => void = () => {},
) {
  if (id === NEW_TOPIC_ID) {
    await createTopicFromThreads(threads, onCommit);
  } else if (id === REMOVE_FROM_TOPIC_ID) {
    onCommit();
    assignThreadsToTopic(threads, null);
  } else if (id.startsWith(ASSIGN_PREFIX)) {
    onCommit();
    assignThreadsToTopic(threads, ThreadTopicId.make(id.slice(ASSIGN_PREFIX.length)));
  }
}

/** Builds "Move to topic" for one thread or a selection; empty where topics do not apply. */
export function useThreadTopicMenu() {
  const indexes = useThreadTopicIndexes();
  return (threads: readonly TopicThread[]): ReadonlyArray<ContextMenuItem<TopicMenuId>> => {
    const project = sharedTopicProject(threads);
    if (project === null) return [];
    // Absent for servers without topics; the sentinel until the first snapshot lists them.
    const index = indexes.get(project.environmentId);
    if (index === undefined || index === EMPTY_THREAD_TOPIC_INDEX) return [];
    const canOperate = readEnvironmentScope(project.environmentId, AuthOrchestrationOperateScope);
    const topics = index.topicsByProjectId.get(project.projectId) ?? [];
    // A membership left behind by Move to project does not count until the next snapshot.
    const currentTopicIds = new Set(threads.map((thread) => threadTopicOf(index, thread)?.id));
    const sharedTopicId = currentTopicIds.size === 1 ? [...currentTopicIds][0] : undefined;
    const anyInTopic = [...currentTopicIds].some((topicId) => topicId !== undefined);
    return [
      {
        id: MOVE_TO_TOPIC_ID,
        label:
          threads.length > 1
            ? m(msg`Move to topic (${{ count: threads.length }})`)
            : m(msg("Move to topic")),
        icon: "hash",
        separatorBefore: true,
        disabled: !canOperate,
        children: [
          ...topics.map((topic) => ({
            id: `${ASSIGN_PREFIX}${topic.id}` as const,
            label: topic.title,
            checked: topic.id === sharedTopicId,
            disabled: !canOperate || topic.id === sharedTopicId,
          })),
          {
            id: NEW_TOPIC_ID,
            label: m(msg("New topic…")),
            separatorBefore: topics.length > 0,
            disabled: !canOperate,
          },
          ...(anyInTopic
            ? [
                {
                  id: REMOVE_FROM_TOPIC_ID,
                  label: m(msg("Remove from topic")),
                  disabled: !canOperate,
                } as const,
              ]
            : []),
        ],
      },
    ];
  };
}

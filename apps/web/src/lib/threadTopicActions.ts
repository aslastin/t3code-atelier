import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import * as ThreadUndo from "@t3tools/client-runtime/state/thread-undo";
import {
  EMPTY_THREAD_TOPIC_INDEX,
  type ThreadTopicIndex,
} from "@t3tools/client-runtime/state/thread-topics";
import {
  type EnvironmentId,
  type ProjectId,
  type ScopedProjectRef,
  type ScopedThreadRef,
  type ThreadId,
  type ThreadTopic,
  ThreadTopicId,
  type ThreadTopicMutation,
} from "@t3tools/contracts";
import { msg } from "gt-react";

import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { draftTopicId, sharedTopicProject } from "../components/Sidebar.topics.logic";
import { requestTopicName } from "../components/TopicNameDialog";
import { showThreadUndoNotice } from "../hooks/showThreadUndoNotice";
import { m } from "../i18n/messages";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { randomUUID } from "./utils";
import {
  readThreadTopicIndexes,
  threadTopicEnvironment,
  trackDraftTopicAssignment,
} from "../state/threadTopics";

// Atelier fork: topic changes from the sidebar and the composer.

interface TopicThread {
  readonly environmentId: EnvironmentId;
  readonly id: ThreadId;
  readonly projectId: ProjectId;
}

export async function mutateTopics(
  environmentId: EnvironmentId,
  mutation: ThreadTopicMutation,
  failureTitle: string,
) {
  const result = await runAtomCommand(
    appAtomRegistry,
    threadTopicEnvironment.mutate,
    { environmentId, input: mutation },
    { reportFailure: false },
  );
  if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: failureTitle,
        description:
          thrownErrorMessage(squashAtomCommandFailure(result), m) ?? m(msg("An error occurred.")),
      }),
    );
  }
  return result;
}

function topicMembers(index: ThreadTopicIndex | undefined, topicId: ThreadTopicId): ThreadId[] {
  if (index === undefined) return [];
  const members: ThreadId[] = [];
  for (const [threadId, memberTopicId] of index.topicIdByThreadId) {
    if (memberTopicId === topicId) members.push(threadId);
  }
  return members;
}

export function assignThreadsToTopic(
  threads: readonly TopicThread[],
  topicId: ThreadTopicId | null,
) {
  const project = sharedTopicProject(threads);
  if (project === null) return;
  void mutateTopics(
    project.environmentId,
    { type: "topic.assign", threadIds: threads.map((thread) => thread.id), topicId },
    m(msg("Could not move threads")),
  );
}

/**
 * Asks for a name, then makes a topic with no threads in the project. Returns it once the dialog
 * closes, before the server answers; null when refused.
 */
export async function createEmptyTopic(projectRef: ScopedProjectRef) {
  const title = await requestTopicName();
  if (title === null) return null;
  const topicId = ThreadTopicId.make(randomUUID());
  void createNamedTopic(projectRef, topicId, title);
  return { topicId, title };
}

/** Makes a topic with no threads under a name already chosen, as the settings page does. */
export function createNamedTopic(
  projectRef: ScopedProjectRef,
  topicId: ThreadTopicId,
  title: string,
) {
  return mutateTopics(
    projectRef.environmentId,
    {
      type: "topic.create",
      topicId,
      projectId: projectRef.projectId,
      title,
      threadIds: [],
    },
    m(msg("Could not create topic")),
  );
}

export function renameTopic(environmentId: EnvironmentId, topicId: ThreadTopicId, title: string) {
  void mutateTopics(
    environmentId,
    { type: "topic.rename", topicId, title },
    m(msg("Could not rename topic")),
  );
}

export function reorderTopic(
  environmentId: EnvironmentId,
  topicId: ThreadTopicId,
  afterTopicId: ThreadTopicId | null,
) {
  void mutateTopics(
    environmentId,
    { type: "topic.reorder", topicId, afterTopicId },
    m(msg("Could not move topic")),
  );
}

export async function disbandTopic(block: {
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly topic: ThreadTopic;
}) {
  const { environmentId } = block;
  const index = readThreadTopicIndexes().get(environmentId);
  // The block is from when the menu opened; another client may have renamed or recolored it since.
  const topic = index?.topicById.get(block.topic.id) ?? block.topic;
  const members = topicMembers(index, topic.id);
  const claim = ThreadUndo.begin("topic-disband", block.key);
  const result = await mutateTopics(
    environmentId,
    { type: "topic.disband", topicId: topic.id },
    m(msg("Could not disband topic")),
  );
  if (result._tag !== "Success") {
    claim.finish();
    return;
  }
  showThreadUndoNotice({
    action: "Disbanded",
    claim,
    failureTitle: m(msg("Failed to undo disband")),
    // The server keeps threads filed under another topic since where they are.
    undo: () =>
      runAtomCommand(
        appAtomRegistry,
        threadTopicEnvironment.mutate,
        {
          environmentId,
          input: {
            type: "topic.create",
            topicId: topic.id,
            projectId: topic.projectId,
            title: topic.title,
            threadIds: members,
            orderKey: topic.orderKey,
            restore: true,
            color: topic.color,
          },
        },
        { reportFailure: false },
      ),
  });
}

/**
 * Files a just-created thread under the topic its draft was started in. A draft that moved to
 * another environment or project, or a project key that only looks like a topic slot, names no
 * topic of the thread's project there, and the thread stays out of topics.
 */
export function assignDraftTopic(
  threadRef: ScopedThreadRef,
  draft: { readonly logicalProjectKey: string; readonly projectId: ProjectId },
) {
  const topicId = draftTopicId(draft.logicalProjectKey);
  if (topicId === null) return;
  const index = readThreadTopicIndexes().get(threadRef.environmentId);
  if (index === undefined) return;
  // Before the first snapshot arrives the server decides, refusing a topic it lacks.
  if (index !== EMPTY_THREAD_TOPIC_INDEX) {
    const topic = index.topicById.get(topicId);
    if (topic === undefined || topic.projectId !== draft.projectId) return;
  }
  void trackDraftTopicAssignment(
    threadRef.environmentId,
    threadRef.threadId,
    topicId,
    mutateTopics(
      threadRef.environmentId,
      { type: "topic.assign", threadIds: [threadRef.threadId], topicId },
      m(msg("Could not add the thread to its topic")),
    ),
  );
}

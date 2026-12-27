import {
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  type ContextMenuItem,
  type ContextMenuSource,
  type EnvironmentId,
  type ProjectIconColor,
  type ScopedProjectRef,
  type ScopedThreadRef,
  type ThreadTopic,
  type ThreadTopicId,
} from "@t3tools/contracts";
import { msg } from "gt-react";

import { useStableCallback } from "../../hooks/useStableCallback";
import { m } from "../../i18n/messages";
import {
  disbandTopic,
  mutateTopics,
  renameTopic,
  reorderTopic,
} from "../../lib/threadTopicActions";
import { readLocalApi } from "../../localApi";
import { readThreadShell } from "../../state/entities";
import { readEnvironmentScope } from "../../state/session";
import { readThreadTopicIndexes } from "../../state/threadTopics";
import { planTopicStep, sidebarTopicKey, topicDraftSlot } from "../Sidebar.topics.logic";
import { requestTopicName } from "../TopicNameDialog";
import {
  topicColorChoices,
  topicColorMenuItem,
  topicColorOfMenuId,
  type TopicColorMenuId,
} from "./topicColorMenu";

// Atelier fork: one topic menu for the boring sidebar's headers, the project filter's topic
// rows and the chat header's topic crumb.

export interface TopicMenuTarget {
  readonly environmentId: EnvironmentId;
  readonly topic: ThreadTopic;
}

export type TopicMenuChoice =
  | "new-thread"
  | "rename"
  | "move-up"
  | "move-down"
  | "settle"
  | "disband"
  | TopicColorMenuId;

/** The topic's menu. `order` lists its project's topics in that environment, in display order. */
function buildTopicMenu(
  topic: ThreadTopic,
  input: { readonly order: readonly ThreadTopicId[]; readonly canOperate: boolean },
): ContextMenuItem<TopicMenuChoice>[] {
  const { order, canOperate } = input;
  return [
    { id: "new-thread", label: m(msg("New thread in topic")) },
    { id: "rename", label: m(msg("Rename topic…")), icon: "pencil", disabled: !canOperate },
    topicColorMenuItem(topic, {
      label: m(msg({ context: "menu item, opens a topic's color choices" })`Color`),
      disabled: !canOperate,
    }),
    {
      id: "move-up",
      label: m(msg({ context: "menu item, moves a topic one place up its list" })`Move up`),
      separatorBefore: true,
      disabled: !canOperate || planTopicStep(order, topic.id, "up") === null,
    },
    {
      id: "move-down",
      label: m(msg({ context: "menu item, moves a topic one place down its list" })`Move down`),
      disabled: !canOperate || planTopicStep(order, topic.id, "down") === null,
    },
    {
      id: "settle",
      label: m(msg("Settle topic")),
      icon: "circle-check",
      separatorBefore: true,
      disabled: !canOperate,
    },
    { id: "disband", label: m(msg("Disband topic")), disabled: !canOperate },
  ];
}

interface TopicSettler {
  /** Settles threads together, as the sidebar does, moving on from the open one. */
  readonly settleThreads: (threads: readonly ScopedThreadRef[]) => void;
  /** Threads a boring sidebar folder draws, whatever the filter picks or the Working shelf holds. */
  readonly folderThreadKeys: () => ReadonlySet<string>;
}

let registeredTopicSettler: TopicSettler | null = null;

/** The sidebar settles a topic's threads, so the open one moves on as a row's Settle does. */
export function registerTopicSettler(settler: TopicSettler): () => void {
  registeredTopicSettler = settler;
  return () => {
    if (registeredTopicSettler === settler) registeredTopicSettler = null;
  };
}

function settleTopic(target: TopicMenuTarget, settler: TopicSettler) {
  // Membership can change while the menu is open, here or on another client.
  const index = readThreadTopicIndexes().get(target.environmentId);
  const members = [...(index?.topicIdByThreadId ?? [])].flatMap(([threadId, topicId]) =>
    topicId === target.topic.id ? [scopeThreadRef(target.environmentId, threadId)] : [],
  );
  const inFolders = settler.folderThreadKeys();
  settler.settleThreads(
    members.filter(
      (ref) =>
        inFolders.has(scopedThreadKey(ref)) &&
        // A thread that left the project keeps a stale membership until the next snapshot.
        readThreadShell(ref)?.projectId === target.topic.projectId,
    ),
  );
}

/** Returns the name chosen once the dialog closes; the server's answer comes later. */
async function renameTopicFromDialog(target: TopicMenuTarget): Promise<string> {
  const current =
    readThreadTopicIndexes().get(target.environmentId)?.topicById.get(target.topic.id) ??
    target.topic;
  const title = await requestTopicName(current.title);
  if (title === null || title === current.title) return current.title;
  renameTopic(target.environmentId, target.topic.id, title);
  return title;
}

/** The project's topics in that environment, in display order, read at call time. */
export function readProjectTopicOrder(target: TopicMenuTarget): ThreadTopicId[] {
  return (
    readThreadTopicIndexes()
      .get(target.environmentId)
      ?.topicsByProjectId.get(target.topic.projectId) ?? []
  ).map(({ id }) => id);
}

/** Moves the topic one place among `order`, by default its project's topics in that environment. */
export function moveTopic(
  target: TopicMenuTarget,
  direction: "up" | "down",
  order: readonly ThreadTopicId[] = readProjectTopicOrder(target),
) {
  const step = planTopicStep(order, target.topic.id, direction);
  if (step !== null) reorderTopic(target.environmentId, target.topic.id, step.afterTopicId);
}

function setTopicColor(target: TopicMenuTarget, color: ProjectIconColor | null) {
  void mutateTopics(
    target.environmentId,
    { type: "topic.setColor", topicId: target.topic.id, color },
    m(msg("Could not change topic color")),
  );
}

/** The Color submenu's choices on their own, as a swatch button opens them. */
export async function showTopicColorMenu(
  target: TopicMenuTarget,
  position: { x: number; y: number },
  source: ContextMenuSource,
) {
  const api = readLocalApi();
  if (!api) return;
  const topic =
    readThreadTopicIndexes().get(target.environmentId)?.topicById.get(target.topic.id) ??
    target.topic;
  const clicked = await settlePromise(() =>
    api.contextMenu.show(topicColorChoices(topic), position, source),
  );
  if (clicked._tag === "Failure" || clicked.value === null) return;
  const color = topicColorOfMenuId(clicked.value);
  if (color !== undefined) setTopicColor(target, color);
}

export function disbandTopicTarget(target: TopicMenuTarget) {
  return disbandTopic({ key: sidebarTopicKey(target.environmentId, target.topic.id), ...target });
}

export interface TopicMenuOutcome {
  readonly choice: TopicMenuChoice;
  /** The name Rename's dialog closed with. */
  readonly title?: string;
}

/**
 * Shows a topic's menu and runs the choice, which it returns once any dialog closes; null when
 * dismissed.
 * Rename uses the name dialog unless `onRename` edits the name in place.
 */
export function useTopicMenu(input: {
  readonly startThread: (projectRef: ScopedProjectRef, draftSlot: string) => Promise<unknown>;
}) {
  return useStableCallback(
    async (
      target: TopicMenuTarget,
      position: { x: number; y: number },
      source: ContextMenuSource,
      options?: {
        readonly onRename?: () => void;
        /**
         * The topics Move up and Move down step over, read when the menu opens and again when
         * a move is chosen; by default all of the project's topics in that environment.
         */
        readonly order?: () => readonly ThreadTopicId[];
        /** Runs once a choice is made, before the action, which may wait on a dialog. */
        readonly onChoose?: (choice: TopicMenuChoice) => void;
      },
    ): Promise<TopicMenuOutcome | null> => {
      const api = readLocalApi();
      if (!api) return null;
      const { environmentId, topic } = target;
      const index = readThreadTopicIndexes().get(environmentId);
      const readOrder = () => options?.order?.() ?? readProjectTopicOrder(target);
      const order = readOrder();
      const settler = registeredTopicSettler;
      const canOperate = readEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
      const items = buildTopicMenu(index?.topicById.get(topic.id) ?? topic, { order, canOperate });
      const clicked = await settlePromise(() =>
        api.contextMenu.show(
          // Without a sidebar there is no active list to settle from.
          settler === null
            ? items.map((item) => (item.id === "settle" ? { ...item, disabled: true } : item))
            : items,
          position,
          source,
        ),
      );
      if (clicked._tag === "Failure" || clicked.value === null) return null;
      const choice = clicked.value;
      options?.onChoose?.(choice);
      const color = topicColorOfMenuId(choice);
      if (color !== undefined) {
        setTopicColor(target, color);
        return { choice };
      }
      switch (choice) {
        case "new-thread":
          void settlePromise(() =>
            input.startThread(
              scopeProjectRef(environmentId, topic.projectId),
              topicDraftSlot(topic.id),
            ),
          );
          break;
        case "rename":
          if (options?.onRename) options.onRename();
          else return { choice, title: await renameTopicFromDialog(target) };
          break;
        case "move-up":
        case "move-down":
          // Read again: the order can change while the menu is open.
          moveTopic(target, choice === "move-up" ? "up" : "down", readOrder());
          break;
        case "settle":
          if (settler !== null) settleTopic(target, settler);
          break;
        case "disband":
          await disbandTopicTarget(target);
          break;
      }
      return { choice };
    },
  );
}

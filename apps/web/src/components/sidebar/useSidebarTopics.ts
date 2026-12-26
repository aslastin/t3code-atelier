import { parseScopedThreadKey, scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import {
  type ContextMenuItem,
  type ContextMenuSource,
  type ScopedProjectRef,
  type ScopedThreadRef,
  type ThreadTopicId,
} from "@t3tools/contracts";
import { msg } from "gt-react";
import { useEffect } from "react";

import { useStableCallback } from "../../hooks/useStableCallback";
import { m } from "../../i18n/messages";
import type { TopicMenuId } from "../../hooks/useThreadTopicMenu";
import { mutateTopics, reorderTopic } from "../../lib/threadTopicActions";
import { useThreadTopicIndexes } from "../../state/threadTopics";
import { useUiStateStore } from "../../uiStateStore";
import {
  arrangeFolderTopics,
  planTopicReorder,
  sidebarTopicExpansionKey,
  sidebarTopicKey,
  topicDraftSlot,
  unfilledFolderTopics,
} from "../Sidebar.topics.logic";
import type { SidebarTopicScope } from "../Sidebar.topicScope.logic";
import { type SidebarTopicHeaderBlock, useSidebarTopicRename } from "./SidebarTopicHeader";
import { registerTopicSettler, useTopicMenu } from "./topicMenu";

// Atelier fork: topic actions for the boring sidebar.

/** Inserts topic items after the item with `afterId`, or at the end. */
export function withTopicMenuItemsAfter<T extends string>(
  items: ReadonlyArray<ContextMenuItem<T>>,
  topicItems: ReadonlyArray<ContextMenuItem<TopicMenuId>>,
  afterId: T,
): ReadonlyArray<ContextMenuItem<T | TopicMenuId>> {
  const index = items.findIndex((item) => item.id === afterId);
  if (index === -1) return [...items, ...topicItems];
  return [...items.slice(0, index + 1), ...topicItems, ...items.slice(index + 1)];
}

export const TOPIC_FILTER_MENU_ID = "topic:filter";

interface TopicFolderGroup {
  readonly projectKey: string;
  readonly memberProjectRefs: ReadonlyArray<ScopedProjectRef>;
}

/**
 * Topic blocks for boring sidebar folders; null while topics do not apply. Topics the filter
 * picked keep their block without active threads, so they can still start one, and so do
 * topics without any thread in a folder the filter does not narrow to topics.
 */
export function useSidebarTopicLayout(
  enabled: boolean,
  routeThreadKey: string | null,
  scope: SidebarTopicScope,
) {
  const indexes = useThreadTopicIndexes();
  const projectExpandedById = useUiStateStore((store) => store.projectExpandedById);
  const setProjectExpanded = useUiStateStore((store) => store.setProjectExpanded);
  const active = enabled && indexes.size > 0;
  const routeRef = active && routeThreadKey !== null ? parseScopedThreadKey(routeThreadKey) : null;
  const routeTopicId =
    routeRef === null
      ? undefined
      : indexes.get(routeRef.environmentId)?.topicIdByThreadId.get(routeRef.threadId);
  const routeTopicKey =
    routeRef === null || routeTopicId === undefined
      ? null
      : sidebarTopicKey(routeRef.environmentId, routeTopicId);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opening a thread, or filing the open one, opens its topic in the persisted expansion state
  useEffect(() => {
    if (routeTopicKey === null) return;
    const key = sidebarTopicExpansionKey(routeTopicKey);
    if (useUiStateStore.getState().projectExpandedById[key] === false) {
      setProjectExpanded(key, true);
    }
  }, [routeTopicKey, setProjectExpanded]);
  // Topics open by default, whatever the legacy folder default says.
  const isCollapsed = (topicKey: string) =>
    projectExpandedById[sidebarTopicExpansionKey(topicKey)] === false;
  const toggleTopic = useStableCallback((topicKey: string) => {
    setProjectExpanded(sidebarTopicExpansionKey(topicKey), isCollapsed(topicKey));
  });
  const unfilledTopicProjects = (group: TopicFolderGroup) =>
    scope.topicKeysByProject.has(group.projectKey) ? [] : group.memberProjectRefs;
  const arrange = active
    ? (threads: readonly EnvironmentThreadShell[], group: TopicFolderGroup) =>
        arrangeFolderTopics({
          threads,
          indexes,
          isCollapsed,
          keptTopics: [...scope.topicByKey.values()].filter(
            (topic) => topic.projectKey === group.projectKey,
          ),
          projects: unfilledTopicProjects(group),
        })
    : null;
  /** Whether the folder shows a topic header without any active thread, so it stays listed. */
  const hasUnfilledTopics = (group: TopicFolderGroup) =>
    active && unfilledFolderTopics(unfilledTopicProjects(group), indexes).length > 0;
  return { arrange, hasUnfilledTopics, toggleTopic };
}

export function useSidebarTopicActions(input: {
  /** Settles threads together, including ones a closed topic does not draw. */
  readonly settleThreads: (threads: readonly ScopedThreadRef[]) => void;
  /** Threads the sidebar lists as rows of their own, whatever the filter picks. */
  readonly listedThreadKeys: () => ReadonlySet<string>;
  /** The folder's topic headers drawn now, in order, which a header's Move up/down steps over. */
  readonly shownTopicOrder: (block: SidebarTopicHeaderBlock) => readonly ThreadTopicId[];
  /** Opens the project's draft for `draftSlot`, kept apart from its other drafts. */
  readonly startThread: (projectRef: ScopedProjectRef, draftSlot: string) => Promise<unknown>;
}) {
  const indexes = useThreadTopicIndexes();
  const showTopicMenu = useTopicMenu({ startThread: input.startThread });

  const settleThreads = useStableCallback(input.settleThreads);
  const listedThreadKeys = useStableCallback(input.listedThreadKeys);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- lends the chat header's topic menu this sidebar's settle, as settleAndAdvance does
  useEffect(
    () => registerTopicSettler({ settleThreads, listedThreadKeys }),
    [settleThreads, listedThreadKeys],
  );

  const startThreadInTopic = useStableCallback((block: SidebarTopicHeaderBlock) => {
    void settlePromise(() =>
      input.startThread(
        scopeProjectRef(block.environmentId, block.topic.projectId),
        topicDraftSlot(block.topic.id),
      ),
    );
  });

  const renameTopic = useStableCallback((block: SidebarTopicHeaderBlock, title: string) => {
    void mutateTopics(
      block.environmentId,
      { type: "topic.rename", topicId: block.topic.id, title },
      m(msg("Could not rename topic")),
    );
  });

  // The header edits its name in place, and moves among the headers it shows: a topic whose
  // threads are all settled has none.
  const showTopicContextMenu = useStableCallback(
    (
      block: SidebarTopicHeaderBlock,
      position: { x: number; y: number },
      source: ContextMenuSource,
    ) => {
      void showTopicMenu(block, position, source, {
        onRename: () => useSidebarTopicRename.setState({ renamingKey: block.key }),
        order: () => input.shownTopicOrder(block),
      });
    },
  );

  const reorderTopics = useStableCallback(
    (moved: SidebarTopicHeaderBlock, target: SidebarTopicHeaderBlock, placeAfter: boolean) => {
      const topics = indexes.get(moved.environmentId)?.topicsByProjectId.get(moved.topic.projectId);
      if (topics === undefined) return;
      const planned = planTopicReorder({
        order: topics.map((topic) => topic.id),
        movedId: moved.topic.id,
        targetId: target.topic.id,
        placeAfter,
      });
      if (planned !== null) reorderTopic(moved.environmentId, moved.topic.id, planned.afterTopicId);
    },
  );

  return {
    reorderTopics,
    startThreadInTopic,
    renameTopic,
    showTopicContextMenu,
    showTopicMenu,
  };
}

import {
  parseScopedThreadKey,
  scopedThreadKey,
  scopeProjectRef,
  scopeThreadRef,
} from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import {
  AuthOrchestrationOperateScope,
  type ContextMenuItem,
  type ContextMenuSource,
  type ScopedProjectRef,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { msg } from "gt-react";
import { useEffect } from "react";

import { useStableCallback } from "../../hooks/useStableCallback";
import { m } from "../../i18n/messages";
import type { TopicMenuId } from "../../hooks/useThreadTopicMenu";
import { disbandTopic, mutateTopics, reorderTopic } from "../../lib/threadTopicActions";
import { readLocalApi } from "../../localApi";
import { readThreadShell } from "../../state/entities";
import { readEnvironmentScope } from "../../state/session";
import { readThreadTopicIndexes, useThreadTopicIndexes } from "../../state/threadTopics";
import { useUiStateStore } from "../../uiStateStore";
import {
  arrangeFolderTopics,
  planTopicReorder,
  sidebarTopicExpansionKey,
  sidebarTopicKey,
  topicDraftSlot,
} from "../Sidebar.topics.logic";
import type { SidebarScopeTopic } from "../Sidebar.topicScope.logic";
import { type SidebarTopicHeaderBlock, useSidebarTopicRename } from "./SidebarTopicHeader";
import { topicColorMenuItem, topicColorOfMenuId } from "./topicColorMenu";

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

/**
 * Topic blocks for boring sidebar folders; null while topics do not apply. Topics the filter
 * picked keep their block without active threads, so they can still start one.
 */
export function useSidebarTopicLayout(
  enabled: boolean,
  routeThreadKey: string | null,
  pickedTopics: ReadonlyMap<string, SidebarScopeTopic>,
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
  const arrange = active
    ? (threads: readonly EnvironmentThreadShell[], projectKey: string) =>
        arrangeFolderTopics({
          threads,
          indexes,
          isCollapsed,
          keptTopics: [...pickedTopics.values()].filter((topic) => topic.projectKey === projectKey),
        })
    : null;
  return { arrange, toggleTopic };
}

export function useSidebarTopicActions(input: {
  /** Settles threads together, including ones a closed topic does not draw. */
  readonly settleThreads: (threads: readonly ScopedThreadRef[]) => void;
  /** Whether the thread is in the active list now, read when a menu choice runs. */
  readonly isActiveThread: (threadKey: string) => boolean;
  /** Opens the project's draft for `draftSlot`, kept apart from its other drafts. */
  readonly startThread: (projectRef: ScopedProjectRef, draftSlot: string) => Promise<unknown>;
}) {
  const indexes = useThreadTopicIndexes();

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

  const showTopicContextMenu = useStableCallback(
    (
      block: SidebarTopicHeaderBlock,
      position: { x: number; y: number },
      source: ContextMenuSource,
    ) => {
      const api = readLocalApi();
      if (!api) return;
      const canOperate = readEnvironmentScope(block.environmentId, AuthOrchestrationOperateScope);
      void (async () => {
        const clicked = await settlePromise(() =>
          api.contextMenu.show(
            [
              { id: "new-thread", label: m(msg("New thread in topic")) },
              {
                id: "rename",
                label: m(msg("Rename topic")),
                icon: "pencil",
                disabled: !canOperate,
              },
              topicColorMenuItem(block.topic, {
                label: m(msg({ context: "menu item, opens a topic's color choices" })`Color`),
                disabled: !canOperate,
              }),
              {
                id: "settle",
                label: m(msg("Settle topic")),
                icon: "circle-check",
                separatorBefore: true,
                disabled: !canOperate,
              },
              { id: "disband", label: m(msg("Disband topic")), disabled: !canOperate },
            ],
            position,
            source,
          ),
        );
        if (clicked._tag === "Failure" || clicked.value === null) return;
        const color = topicColorOfMenuId(clicked.value);
        if (color !== undefined) {
          void mutateTopics(
            block.environmentId,
            { type: "topic.setColor", topicId: block.topic.id, color },
            m(msg("Could not change topic color")),
          );
          return;
        }
        switch (clicked.value) {
          case "new-thread":
            startThreadInTopic(block);
            return;
          case "rename":
            useSidebarTopicRename.setState({ renamingKey: block.key });
            return;
          case "settle": {
            // Membership can change while the menu is open, here or on another client.
            const index = readThreadTopicIndexes().get(block.environmentId);
            const members = [...(index?.topicIdByThreadId ?? [])].flatMap(([threadId, topicId]) =>
              topicId === block.topic.id ? [scopeThreadRef(block.environmentId, threadId)] : [],
            );
            // A thread that left the project keeps a stale membership until the next snapshot.
            input.settleThreads(
              members.filter(
                (ref) =>
                  input.isActiveThread(scopedThreadKey(ref)) &&
                  readThreadShell(ref)?.projectId === block.topic.projectId,
              ),
            );
            return;
          }
          case "disband":
            await disbandTopic(block);
            return;
        }
      })();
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
  };
}

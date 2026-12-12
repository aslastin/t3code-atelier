import { filterVisibleThreadListThreads } from "@t3tools/client-runtime/state/thread-list";
import { effectiveSnoozed } from "@t3tools/client-runtime/state/thread-settled";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/models";
import type { ThreadTopicIndex } from "@t3tools/client-runtime/state/thread-topics";
import { type EnvironmentId, type ProjectId, ThreadTopicId } from "@t3tools/contracts";
import { CircleDashedIcon, HashIcon } from "lucide-react";

import { useComposerDraftStore } from "../../composerDraftStore";
import { useConnectedEnvironmentIds } from "../../state/environments";
import {
  useDraftTopicAssignments,
  useThreadTopicIndexes,
  useThreadTopicReadiness,
} from "../../state/threadTopics";
import { useUiStateStore } from "../../uiStateStore";
import { draftTopicId } from "../Sidebar.topics.logic";
import {
  buildSidebarScopeMenuItems,
  collectSidebarTopicKeys,
  createSidebarTopicScopeMatcher,
  describeSidebarScope,
  resolveSidebarTopicScope,
  type SidebarScopeMenuItem,
  type SidebarScopePick,
  sidebarTopicScopePending,
  type SidebarTopicScope,
} from "../Sidebar.topicScope.logic";

// Atelier fork: topics in the sidebar's project filter.

interface ScopeGroup {
  readonly projectKey: string;
  readonly memberProjectRefs: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly projectId: ProjectId;
  }>;
}

export function useSidebarTopicScope(input: {
  /** Projects the filter can pick. */
  readonly groups: readonly ScopeGroup[];
  /** Picked projects, resolved against `groups`. */
  readonly projectKeys: readonly string[];
}) {
  const allIndexes = useThreadTopicIndexes();
  const readiness = useThreadTopicReadiness();
  const connectedEnvironmentIds = useConnectedEnvironmentIds();
  const assignments = useDraftTopicAssignments();
  // An environment's empty index before its first snapshot would file every thread under No topic.
  const indexes = new Map(
    [...allIndexes].filter(([environmentId]) => readiness.loaded.has(environmentId)),
  );
  const topicKeys = useUiStateStore((store) => store.sidebarTopicScopeKeys);
  const setTopicKeys = useUiStateStore((store) => store.setSidebarTopicScopeKeys);
  // A string, so the selector stays stable while drafts change elsewhere.
  const draftTopics = useComposerDraftStore((store) =>
    Object.values(store.draftThreadsByThreadKey)
      .flatMap((session) => {
        const topicId = draftTopicId(session.logicalProjectKey);
        return topicId === null ? [] : [`${session.environmentId}:${session.threadId}\n${topicId}`];
      })
      .join("\n\n"),
  );
  const scope = resolveSidebarTopicScope({
    groups: input.groups,
    projectKeys: input.projectKeys,
    topicKeys,
    indexes,
  });
  const matcher = createSidebarTopicScopeMatcher({
    scope,
    groups: input.groups,
    indexes,
    // A sent draft's session can finalize before its assignment lands, which the tracker covers.
    draftTopicIdByThread: new Map([
      ...(draftTopics === ""
        ? []
        : draftTopics.split("\n\n").map((entry) => {
            const [threadKey = "", topicId = ""] = entry.split("\n");
            return [threadKey, ThreadTopicId.make(topicId)] as const;
          })),
      ...assignments,
    ]),
  });
  const pending = sidebarTopicScopePending({
    unresolvedTopicKeys: scope.unresolvedTopicKeys,
    groups: input.groups,
    connected: new Set(connectedEnvironmentIds),
    configured: readiness.configured,
    served: new Set(allIndexes.keys()),
    // A failed subscription counts as answered, so its stale keys never hold the list empty.
    answered: readiness.answered,
  });
  return { indexes, scope, matcher, pending, setTopicKeys };
}

/** Topics a folder would show: those with an active thread, as in the boring sidebar. */
export function listedSidebarTopicKeys(
  threads: readonly EnvironmentThreadShell[],
  delegatedUnderParent: ReadonlySet<string>,
  indexes: Parameters<typeof collectSidebarTopicKeys>[1],
): ReadonlySet<string> {
  if (indexes.size === 0) return new Set();
  const now = new Date().toISOString();
  return collectSidebarTopicKeys(
    filterVisibleThreadListThreads(threads, { delegatedUnderParent }).filter(
      (thread) =>
        thread.pinnedAt == null &&
        thread.settledOverride !== "settled" &&
        !effectiveSnoozed(thread, { now }),
    ),
    indexes,
  );
}

/** What the project filter menu needs to list topics; the sidebar passes it. */
export interface SidebarTopicScopeMenu {
  readonly scope: SidebarTopicScope;
  readonly indexes: ReadonlyMap<EnvironmentId, ThreadTopicIndex>;
  /** Topic keys with an active thread. The menu reads them when it opens. */
  readonly readListedTopicKeys: () => ReadonlySet<string>;
  /** A plain click keeps only the picked topic. */
  readonly onPick: (pick: SidebarScopePick) => void;
  /** Shift adds or removes the topic. */
  readonly onToggle: (pick: SidebarScopePick) => void;
}

type SidebarTopicScopeRow = Extract<SidebarScopeMenuItem, { kind: "topic" }>;

/**
 * The project filter menu's rows as keys, each project followed by its topics. Null when no
 * environment serves topics and none is picked, so the menu keeps its own project keys.
 */
export function sidebarTopicScopeMenuRows(input: {
  readonly topics: Pick<SidebarTopicScopeMenu, "scope" | "indexes">;
  readonly listedTopicKeys: ReadonlySet<string>;
  /** The menu's rows without topics ("Add project", "All projects", projects), in menu order. */
  readonly projectKeys: readonly string[];
  /** The rows of `projectKeys` the query keeps. */
  readonly shownProjectKeys: readonly string[];
  readonly groupByKey: ReadonlyMap<string, ScopeGroup>;
  readonly labelOf: (key: string) => string;
  readonly query: string;
  readonly matches: (label: string, query: string) => boolean;
  readonly noTopicLabel: string;
}) {
  const { topics, query } = input;
  if (topics.indexes.size === 0 && topics.scope.topicKeys.length === 0) return null;
  const shared = {
    projectItems: input.projectKeys.map((key) => ({ value: key, label: input.labelOf(key) })),
    groupByKey: input.groupByKey,
    scope: topics.scope,
    indexes: topics.indexes,
    listedTopicKeys: input.listedTopicKeys,
    matches: input.matches,
    noTopicLabel: input.noTopicLabel,
  };
  const open = buildSidebarScopeMenuItems({
    ...shared,
    shownValues: new Set(input.projectKeys),
    query: "",
  });
  const shown =
    query.length === 0
      ? open
      : buildSidebarScopeMenuItems({
          ...shared,
          shownValues: new Set(input.shownProjectKeys),
          query,
        });
  const topicByKey = new Map<string, SidebarTopicScopeRow>();
  const pickByKey = new Map<string, SidebarScopePick>();
  for (const item of query.length === 0 ? open : [...open, ...shown]) {
    if (item.kind !== "topic") continue;
    topicByKey.set(item.value, item);
    pickByKey.set(item.value, { kind: "topic", projectKey: item.projectKey, key: item.value });
  }
  const openKeys = open.map((item) => item.value);
  const shownKeys = query.length === 0 ? openKeys : shown.map((item) => item.value);
  return {
    /** The rows without a query, which the menu opens on. */
    openKeys,
    /** The rows the query keeps. */
    shownKeys,
    // Search lists topics of projects outside the filter; the full list must hold them too.
    allKeys: query.length === 0 ? openKeys : [...new Set([...openKeys, ...shownKeys])],
    topicByKey,
    pickByKey,
  };
}

/** The filter's picks for its button's label, topics named under their project. */
export function describeSidebarTopicScope(
  scope: SidebarTopicScope,
  groups: ReadonlyArray<{ readonly projectKey: string; readonly displayName: string }>,
  noTopicLabel: string,
): string {
  return describeSidebarScope({
    scope,
    projectLabel: (projectKey) =>
      groups.find((group) => group.projectKey === projectKey)?.displayName ?? projectKey,
    noTopicLabel,
  }).join(", ");
}

export function SidebarTopicScopeIcon(props: { noTopic: boolean }) {
  return props.noTopic ? (
    <CircleDashedIcon className="size-4 shrink-0 text-muted-foreground" />
  ) : (
    <HashIcon className="size-4 shrink-0 text-muted-foreground" />
  );
}

/** Marks the filter button while topics narrow it. */
export function SidebarTopicScopeBadge() {
  return (
    <span className="pointer-events-none absolute right-0 bottom-0 grid size-3.5 place-items-center rounded-full bg-sidebar">
      <HashIcon className="size-2.5" strokeWidth={3} aria-hidden />
    </span>
  );
}

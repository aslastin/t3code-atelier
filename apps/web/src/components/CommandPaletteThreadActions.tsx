import type { ContextMenuItem, ScopedThreadRef } from "@t3tools/contracts";
import {
  ArchiveIcon,
  CheckIcon,
  CircleCheckIcon,
  CircleDashedIcon,
  ClockIcon,
  CopyIcon,
  FolderIcon,
  FolderPlusIcon,
  GitBranchIcon,
  HashIcon,
  type LucideIcon,
  ListTreeIcon,
  UngroupIcon,
  MailOpenIcon,
  MessageSquareIcon,
  MessageSquarePlusIcon,
  MonitorUpIcon,
  PinIcon,
  PinOffIcon,
  PlusIcon,
  RefreshCwIcon,
  SquareArrowDownLeftIcon,
  SquareArrowOutUpRightIcon,
  TimerIcon,
  Trash2Icon,
} from "lucide-react";

import { type ThreadMenuId, useThreadActionMenu } from "../hooks/useThreadActionMenu";
import {
  ADDON_ICON_CLASS,
  ITEM_ICON_CLASS,
  type CommandPaletteActionItem,
  type CommandPaletteSubmenuItem,
} from "./CommandPalette.logic";
import {
  isTopicMenuId,
  NEW_TOPIC_ID,
  REMOVE_FROM_TOPIC_ID,
  topicIdOfMenuId,
} from "../hooks/useThreadTopicMenu";
import { useThreadTopicIndexes } from "../state/threadTopics";
import { TOPIC_COLOR_MENU_ID, topicColorOfMenuId } from "./sidebar/topicColorMenu";
import { ThreadTopicMark } from "./ThreadTopicMark";
import { THREAD_ACTION_SHORTCUTS } from "./threadActionMenu.logic";

const ICONS: Record<string, LucideIcon> = {
  "list-tree": ListTreeIcon,
  ungroup: UngroupIcon,
  archive: ArchiveIcon,
  "circle-check": CircleCheckIcon,
  clock: ClockIcon,
  copy: CopyIcon,
  folder: FolderIcon,
  "folder-plus": FolderPlusIcon,
  "git-branch": GitBranchIcon,
  hash: HashIcon,
  "mail-open": MailOpenIcon,
  "message-square": MessageSquareIcon,
  "message-square-plus": MessageSquarePlusIcon,
  "monitor-up": MonitorUpIcon,
  pin: PinIcon,
  "pin-off": PinOffIcon,
  "refresh-cw": RefreshCwIcon,
  "square-arrow-down-left": SquareArrowDownLeftIcon,
  "square-arrow-out-up-right": SquareArrowOutUpRightIcon,
  timer: TimerIcon,
  trash: Trash2Icon,
};

// The palette has its own rows for these, and no inline title editor for rename.
const SKIPPED: ReadonlySet<ThreadMenuId> = new Set(["rename", "project-settings"]);

const SEARCH_TERMS: Partial<Record<ThreadMenuId, ReadonlyArray<string>>> = {
  popout: ["popout", "pop out", "detach", "window", "new window", "main window"],
};

/** The open thread's menu actions (settle, pin, snooze, archive...) as palette rows. */
export function useCommandPaletteThreadActions(input: {
  readonly threadRef: ScopedThreadRef | null;
  readonly projectCwd: string | null;
}): Array<CommandPaletteActionItem | CommandPaletteSubmenuItem> {
  const { readMenu } = useThreadActionMenu({ ...input, canShareWithGuest: false });
  const topicIndexes = useThreadTopicIndexes();
  const topicIndex = input.threadRef ? topicIndexes.get(input.threadRef.environmentId) : undefined;
  const threadTopicId = input.threadRef
    ? topicIndex?.topicIdByThreadId.get(input.threadRef.threadId)
    : undefined;
  const threadTopic =
    threadTopicId === undefined ? undefined : topicIndex?.topicById.get(threadTopicId);
  // Rows show the topic's mark in each color, so the menu's swatch images go unused.
  const menu = readMenu(undefined, { topicSwatches: false });
  if (!menu) return [];

  const toPaletteItem = (
    item: ContextMenuItem<ThreadMenuId>,
  ): CommandPaletteActionItem | CommandPaletteSubmenuItem | null => {
    if (SKIPPED.has(item.id)) return null;
    const Icon = item.icon ? ICONS[item.icon] : undefined;
    // Atelier fork: a "Move to topic" destination shows its topic's mark, and its other rows
    // take icons too, so their titles line up. "Topic color" rows show the mark in each color.
    const topicId = topicIdOfMenuId(item.id);
    const pickedColor = topicColorOfMenuId(item.id);
    const colorMark =
      threadTopic === undefined
        ? null
        : item.id === TOPIC_COLOR_MENU_ID
          ? threadTopic
          : pickedColor === undefined
            ? null
            : { id: threadTopic.id, color: pickedColor };
    const TopicActionIcon =
      item.id === NEW_TOPIC_ID
        ? PlusIcon
        : item.id === REMOVE_FROM_TOPIC_ID
          ? CircleDashedIcon
          : undefined;
    const shared = {
      value: `thread-action:${item.id}`,
      searchTerms: [...(SEARCH_TERMS[item.id] ?? [])],
      title: item.label,
      icon: colorMark ? (
        <ThreadTopicMark topic={colorMark} className="size-4" />
      ) : topicId ? (
        <ThreadTopicMark
          topic={{ id: topicId, color: topicIndex?.topicById.get(topicId)?.color ?? null }}
          className="size-4"
        />
      ) : TopicActionIcon ? (
        <TopicActionIcon className={ITEM_ICON_CLASS} />
      ) : Icon ? (
        <Icon className={ITEM_ICON_CLASS} />
      ) : null,
      ...(item.detail ? { description: item.detail } : {}),
      ...(item.disabled ? { disabled: true } : {}),
    };
    if (item.children) {
      // Palette search lists children directly, so they inherit the parent's disabled state.
      const children = item.children.flatMap(
        (child) => toPaletteItem(item.disabled ? { ...child, disabled: true } : child) ?? [],
      );
      if (children.length === 0) return null;
      return {
        ...shared,
        kind: "submenu",
        addonIcon: Icon ? <Icon className={ADDON_ICON_CLASS} /> : null,
        groups: [{ value: shared.value, label: item.label, items: children }],
      };
    }
    // Atelier fork: a topic item has no shortcut of its own.
    const shortcutCommand = isTopicMenuId(item.id) ? undefined : THREAD_ACTION_SHORTCUTS[item.id];
    return {
      ...shared,
      kind: "action",
      ...(shortcutCommand ? { shortcutCommand } : {}),
      ...(item.checked !== undefined ? { checked: item.checked } : {}),
      ...(item.checked
        ? {
            titleTrailingContent: (
              <CheckIcon className="ms-auto size-4 shrink-0 text-muted-foreground/70" />
            ),
          }
        : {}),
      run: () => menu.run(item.id),
    };
  };

  return menu.items.flatMap((item) => toPaletteItem(item) ?? []);
}

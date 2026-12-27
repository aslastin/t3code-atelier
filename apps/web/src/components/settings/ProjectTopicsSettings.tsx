import { useAtomValue } from "@effect/atom-react";
import { Atom } from "effect/reactivity";
import { scopeProjectRef, scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { ThreadTopicIndex } from "@t3tools/client-runtime/state/thread-topics";
import {
  AuthOrchestrationOperateScope,
  EnvironmentId,
  resolveEnvironmentMachineKind,
  type ThreadId,
  type ProjectId,
  THREAD_TOPIC_TITLE_MAX_LENGTH,
  type ThreadTopic,
  ThreadTopicId,
} from "@t3tools/contracts";
import { ChevronDownIcon, ChevronUpIcon, PlusIcon, Trash2Icon, Undo2Icon } from "lucide-react";
import { part, plural, T, useGT, useMessages } from "gt-react";
import { type KeyboardEvent as ReactKeyboardEvent, useRef, useState } from "react";

import { contextMenuSourceOf } from "../../contextMenuSource";
import {
  threadUndoNoticeSummary,
  undoLatestThreadAction,
  useThreadUndoNotice,
} from "../../hooks/showThreadUndoNotice";
import { useArchivedThreadSnapshots } from "../../lib/archivedThreadsState";
import { createNamedTopic, renameTopic } from "../../lib/threadTopicActions";
import { cn, randomUUID } from "../../lib/utils";
import { PROJECT_ICON_COLORS } from "../../projectIconColors";
import { useEnvironments, usePrimaryEnvironmentId } from "../../state/environments";
import { readThreadShell, useThreadShellsForProjectRefs } from "../../state/entities";
import { environmentShell } from "../../state/shell";
import { useEnvironmentsWithScope } from "../../state/session";
import { useThreadTopicIndexes } from "../../state/threadTopics";
import type { SidebarProjectGroupMember } from "../../sidebarProjectGrouping";
import { threadTopicColor } from "../../threadTopicColor";
import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { planTopicStep, sidebarTopicKey } from "../Sidebar.topics.logic";
import { disbandTopicTarget, moveTopic, showTopicColorMenu } from "../sidebar/topicMenu";
import { ThreadTopicMark } from "../ThreadTopicMark";
import { Button, InlineButton } from "../ui/button";
import { Input } from "../ui/input";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import {
  type ProjectTopicGroup,
  type ProjectTopicRow,
  projectTopicGroups,
} from "./ProjectTopicsSettings.logic";
import { settingsScopeEnvironmentLabels } from "./settingsScopeAxis";
import { SettingsRow, SettingsSection } from "./settingsLayout";

// Atelier fork: a project's topics, managed from its settings page.

const EMPTY_THREAD_KEYS: ReadonlySet<string> = new Set();

const findThreadShell = (environmentId: EnvironmentId, threadId: ThreadId) =>
  readThreadShell(scopeThreadRef(environmentId, threadId));

/**
 * Threads the shell removed since its last full snapshot, archived or deleted, for environments
 * keyed by their ids joined with newlines. The same set comes back until a removal changes it.
 */
const removedThreadKeysAtom = Atom.family((environmentKey: string) => {
  const environmentIds = environmentKey === "" ? [] : environmentKey.split("\n");
  let previousRemovals: ReadonlyArray<ReadonlyMap<ThreadId, number>> = [];
  let previous: ReadonlySet<string> = EMPTY_THREAD_KEYS;
  return Atom.make((get) => {
    const removals = environmentIds.map(
      (environmentId) =>
        get(environmentShell.stateValueAtom(EnvironmentId.make(environmentId))).removedAt,
    );
    if (
      removals.length === previousRemovals.length &&
      removals.every((removal, index) => removal === previousRemovals[index])
    ) {
      return previous;
    }
    previousRemovals = removals;
    previous = new Set(
      environmentIds.flatMap((environmentId, index) =>
        Array.from(removals[index]!.keys(), (threadId) => `${environmentId}:${threadId}`),
      ),
    );
    return previous;
  }).pipe(Atom.withLabel(`atelier-topic-settings:removed-threads:${environmentKey}`));
});

interface TopicDraft {
  readonly environmentId: EnvironmentId;
  readonly projectId: ProjectId;
  readonly topicId: ThreadTopicId;
  /** Set once the name is sent; the row stays until the topic reaches the list. */
  readonly title: string | null;
}

export function ProjectTopicsSettings(props: {
  readonly members: ReadonlyArray<SidebarProjectGroupMember>;
}) {
  const gt = useGT();
  const m = useMessages();
  const indexes = useThreadTopicIndexes();
  // The sidebar's undo notice sits under the settings dialog, so Disband offers Undo here too.
  const undoNotice = useThreadUndoNotice((state) => state.notice);
  const threads = useThreadShellsForProjectRefs(
    props.members.map((member) => scopeProjectRef(member.environmentId, member.id)),
  );
  const editableIds = useEnvironmentsWithScope(props.members, AuthOrchestrationOperateScope);
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const [renamingKey, setRenamingKey] = useState<string | null>(null);
  const [draft, setDraft] = useState<TopicDraft | null>(null);
  if (
    draft?.title != null &&
    indexes.get(draft.environmentId)?.topicById.has(draft.topicId) === true
  ) {
    setDraft(null);
  }
  const grouping = {
    members: props.members,
    indexes,
    threads,
    findShell: findThreadShell,
    primaryEnvironmentId,
  };
  const firstGroups = projectTopicGroups({ ...grouping, goneThreadKeys: EMPTY_THREAD_KEYS });
  // Only environments with member threads the shells leave out pay for the archived list.
  const unloadedEnvironmentIds = firstGroups.flatMap((group) =>
    group.hasUnloadedMembers ? [group.environmentId] : [],
  );
  const archived = useArchivedThreadSnapshots(unloadedEnvironmentIds);
  const removedThreadKeys = useAtomValue(
    removedThreadKeysAtom(unloadedEnvironmentIds.toSorted().join("\n")),
  );
  const goneThreadKeys = new Set([
    ...removedThreadKeys,
    ...archived.snapshots.flatMap(({ environmentId, snapshot }) =>
      snapshot.threads.map((thread) => `${environmentId}:${thread.id}`),
    ),
  ]);
  const groups =
    goneThreadKeys.size === 0 ? firstGroups : projectTopicGroups({ ...grouping, goneThreadKeys });
  if (groups.length === 0) return null;

  const sendDraft = (sent: TopicDraft, title: string) => {
    setDraft({ ...sent, title });
    void createNamedTopic(
      scopeProjectRef(sent.environmentId, sent.projectId),
      sent.topicId,
      title,
    ).then((result) => {
      if (result._tag === "Failure") {
        setDraft((current) => (current?.topicId === sent.topicId ? null : current));
      }
    });
  };

  return (
    <div className="space-y-2">
      <SettingsSection
        id="project-topics"
        title={gt({ context: "settings section title, a project's thread topics" })`Topics`}
        description={<T>Topics group a project's threads in the sidebar.</T>}
      >
        {groups.map((group) => (
          <TopicGroup
            key={group.environmentId}
            group={group}
            index={indexes.get(group.environmentId)!}
            members={props.members}
            showHeader={groups.length > 1}
            canOperate={editableIds.has(group.environmentId)}
            renamingKey={renamingKey}
            onRenamingKeyChange={setRenamingKey}
            draft={draft?.environmentId === group.environmentId ? draft : null}
            onStartDraft={() =>
              setDraft({
                environmentId: group.environmentId,
                projectId: group.projectId,
                topicId: ThreadTopicId.make(randomUUID()),
                title: null,
              })
            }
            onSendDraft={sendDraft}
            onCancelDraft={(topicId) =>
              setDraft((current) => (current?.topicId === topicId ? null : current))
            }
          />
        ))}
      </SettingsSection>
      {undoNotice?.action === "Disbanded" ? (
        <p className="flex items-center gap-2 px-3 text-xs text-muted-foreground sm:px-4">
          <span>{threadUndoNoticeSummary(undoNotice, m)}</span>
          <InlineButton onClick={undoLatestThreadAction}>
            <Undo2Icon aria-hidden className="size-3.5" />
            {/* Modal pages turn the undo shortcut off, so the label offers none. */}
            {gt`Undo`}
          </InlineButton>
        </p>
      ) : null}
    </div>
  );
}

function TopicGroup(props: {
  readonly group: ProjectTopicGroup;
  readonly index: ThreadTopicIndex;
  readonly members: ReadonlyArray<SidebarProjectGroupMember>;
  readonly showHeader: boolean;
  readonly canOperate: boolean;
  readonly renamingKey: string | null;
  readonly onRenamingKeyChange: (key: string | null) => void;
  readonly draft: TopicDraft | null;
  readonly onStartDraft: () => void;
  readonly onSendDraft: (draft: TopicDraft, title: string) => void;
  readonly onCancelDraft: (topicId: ThreadTopicId) => void;
}) {
  const gt = useGT();
  const { environments } = useEnvironments();
  const { group, canOperate, draft } = props;
  const newTopicRef = useRef<HTMLButtonElement>(null);
  const environment = environments.find(
    (candidate) => candidate.environmentId === group.environmentId,
  );
  const labels = environment
    ? settingsScopeEnvironmentLabels(environment, environments)
    : {
        primary:
          props.members.find((member) => member.environmentId === group.environmentId)
            ?.environmentLabel ?? group.environmentId,
        secondary: "",
      };
  return (
    <>
      {props.showHeader ? (
        <div className="flex min-w-0 items-center gap-2 bg-muted/40 px-3 py-2 text-xs text-muted-foreground first:rounded-t-xl sm:px-4">
          <EnvironmentMachineIcon
            aria-hidden
            kind={resolveEnvironmentMachineKind(environment?.serverConfig ?? null)}
            className="size-3.5 shrink-0"
          />
          <span className="truncate font-medium">{labels.primary}</span>
          {labels.secondary ? <span className="truncate">{labels.secondary}</span> : null}
        </div>
      ) : null}
      {group.topics.length === 0 && draft === null ? (
        <p className="px-3 py-3 text-sm text-muted-foreground sm:px-4">
          <T>No topics yet.</T>
        </p>
      ) : null}
      {group.topics.map((row) => {
        const key = sidebarTopicKey(group.environmentId, row.topic.id);
        return (
          <TopicRow
            key={key}
            environmentId={group.environmentId}
            row={row}
            order={(props.index.topicsByProjectId.get(row.topic.projectId) ?? []).map(
              ({ id }) => id,
            )}
            canOperate={canOperate}
            renaming={canOperate && props.renamingKey === key}
            onRename={() => props.onRenamingKeyChange(key)}
            onRenameEnd={() => props.onRenamingKeyChange(null)}
          />
        );
      })}
      {draft !== null && canOperate ? (
        <SettingsRow
          key={draft.topicId}
          data-topic-draft=""
          title={
            <span className="flex min-w-0 items-center gap-2">
              <ThreadTopicMark topic={{ id: draft.topicId, color: null }} className="size-3.5" />
              {draft.title === null ? (
                <TopicNameInput
                  title=""
                  onCommit={(title) => {
                    const trimmed = title.trim();
                    if (trimmed.length > 0) props.onSendDraft(draft, trimmed);
                    else afterNextClickOrKey(() => props.onCancelDraft(draft.topicId));
                  }}
                  onCancel={() => props.onCancelDraft(draft.topicId)}
                  // The dialog would move focus to some other control once the field is gone.
                  onKeyboardFinish={() => newTopicRef.current?.focus()}
                />
              ) : (
                <span className="truncate">{draft.title}</span>
              )}
            </span>
          }
          description={gt`No threads`}
        />
      ) : null}
      {canOperate ? (
        <button
          ref={newTopicRef}
          type="button"
          className="flex w-full items-center gap-2 px-3 py-2.5 text-left text-sm text-muted-foreground outline-none last:rounded-b-xl hover:bg-accent/50 hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring sm:px-4"
          onClick={props.onStartDraft}
        >
          <PlusIcon aria-hidden className="size-3.5" />
          {props.showHeader
            ? gt`New topic in ${{ environment: labels.primary }}`
            : gt({ context: "button, adds a topic to the project" })`New topic`}
        </button>
      ) : (
        <p className="px-3 py-2.5 text-xs text-muted-foreground sm:px-4">
          <T>You can see this environment's topics but not change them.</T>
        </p>
      )}
    </>
  );
}

function TopicRow(props: {
  readonly environmentId: EnvironmentId;
  readonly row: ProjectTopicRow;
  /** Its project's topics in this environment, which Move up and Move down step over. */
  readonly order: readonly ThreadTopicId[];
  readonly canOperate: boolean;
  readonly renaming: boolean;
  readonly onRename: () => void;
  readonly onRenameEnd: () => void;
}) {
  const gt = useGT();
  const { environmentId, row, order, canOperate } = props;
  const { topic } = row;
  const target = { environmentId, topic };
  const title = topic.title;
  const count = row.threadCount;
  // Set when Enter or Escape ends a rename, so focus returns to the name.
  const refocusNameRef = useRef(false);
  const description =
    count === 0
      ? gt`No threads`
      : row.allSettled
        ? gt`${plural(
            { count },
            {
              one: part`${{ count }} thread, settled`,
              other: part`${{ count }} threads, all settled`,
            },
          )}`
        : gt`${plural({ count }, { one: part`${{ count }} thread`, other: part`${{ count }} threads` })}`;
  return (
    <SettingsRow
      data-testid="settings-topic"
      title={
        <span className="flex min-w-0 items-center gap-2">
          <ThreadTopicMark topic={topic} className="size-3.5" />
          {props.renaming ? (
            <TopicNameInput
              title={title}
              onCommit={(next) => {
                props.onRenameEnd();
                const trimmed = next.trim();
                if (trimmed.length > 0 && trimmed !== title) {
                  renameTopic(environmentId, topic.id, trimmed);
                }
              }}
              onCancel={props.onRenameEnd}
              onKeyboardFinish={() => {
                refocusNameRef.current = true;
              }}
            />
          ) : canOperate ? (
            <SharedTooltipTrigger
              render={
                <button
                  ref={(element) => {
                    if (element === null || !refocusNameRef.current) return;
                    refocusNameRef.current = false;
                    element.focus();
                  }}
                  type="button"
                  className="-mx-1 min-w-0 cursor-text truncate rounded-sm px-1 text-left outline-none hover:bg-accent focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
                  onClick={props.onRename}
                />
              }
              label={gt({ context: "tooltip, edits a topic's name in place" })`Rename`}
            >
              {title}
            </SharedTooltipTrigger>
          ) : (
            <span className="truncate">{title}</span>
          )}
        </span>
      }
      description={description}
      control={
        canOperate ? (
          <span className="flex items-center gap-0.5">
            <SharedTooltipTrigger
              render={
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost-muted"
                  aria-label={gt`Color of ${{ topic: title }}`}
                  onClick={(event) => {
                    const bounds = event.currentTarget.getBoundingClientRect();
                    void showTopicColorMenu(
                      target,
                      { x: bounds.left, y: bounds.bottom },
                      contextMenuSourceOf(event),
                    );
                  }}
                />
              }
              label={gt({ context: "menu item, opens a topic's color choices" })`Color`}
            >
              <TopicSwatch topic={topic} />
            </SharedTooltipTrigger>
            <SharedTooltipTrigger
              render={
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost-muted"
                  aria-label={gt`Move ${{ topic: title }} up`}
                  disabled={planTopicStep(order, topic.id, "up") === null}
                  onClick={() => moveTopic(target, "up")}
                />
              }
              label={gt({ context: "menu item, moves a topic one place up its list" })`Move up`}
            >
              <ChevronUpIcon aria-hidden />
            </SharedTooltipTrigger>
            <SharedTooltipTrigger
              render={
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost-muted"
                  aria-label={gt`Move ${{ topic: title }} down`}
                  disabled={planTopicStep(order, topic.id, "down") === null}
                  onClick={() => moveTopic(target, "down")}
                />
              }
              label={gt({ context: "menu item, moves a topic one place down its list" })`Move down`}
            >
              <ChevronDownIcon aria-hidden />
            </SharedTooltipTrigger>
            <SharedTooltipTrigger
              render={
                <Button
                  type="button"
                  size="icon-xs"
                  variant="ghost-muted"
                  aria-label={gt`Disband ${{ topic: title }}`}
                  onClick={() => void disbandTopicTarget(target)}
                />
              }
              label={gt`Disband topic`}
            >
              <Trash2Icon aria-hidden />
            </SharedTooltipTrigger>
          </span>
        ) : undefined
      }
    />
  );
}

function TopicSwatch(props: { readonly topic: Pick<ThreadTopic, "id" | "color"> }) {
  const color = threadTopicColor(props.topic);
  const swatch = PROJECT_ICON_COLORS.find((option) => option.value === color)?.swatchClassName;
  return (
    <span aria-hidden className={cn("size-3 rounded-full", swatch ?? "bg-muted-foreground")} />
  );
}

// An empty row that closed as its field blurred would shift the rows below before the click
// that blurred it lands, so it waits for that click, or for the key that moved focus. A field
// that got focus back meanwhile, as when the window returns, stays.
function afterNextClickOrKey(run: () => void) {
  const done = () => {
    window.removeEventListener("click", done);
    window.removeEventListener("keyup", done);
    if (document.activeElement?.closest("[data-topic-draft]")) return;
    run();
  };
  window.addEventListener("click", done);
  window.addEventListener("keyup", done);
}

// Mounted only while editing, so each edit starts uncommitted.
function TopicNameInput(props: {
  readonly title: string;
  readonly onCommit: (title: string) => void;
  readonly onCancel: () => void;
  /** Runs after Enter or Escape, not after a blur, to place focus. */
  readonly onKeyboardFinish: () => void;
}) {
  const gt = useGT();
  const [value, setValue] = useState(props.title);
  // Enter and Escape blur the input as it unmounts; that blur must not commit again.
  const settledRef = useRef(false);
  const handleKeyDown = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter") {
      event.preventDefault();
      settledRef.current = true;
      props.onCommit(value);
      props.onKeyboardFinish();
    } else if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      settledRef.current = true;
      props.onCancel();
      props.onKeyboardFinish();
    }
  };
  return (
    <Input
      nativeInput
      autoFocus
      size="sm"
      // Keeps the row's height and the name's place while editing.
      className="-my-[3px] -ms-1.5 w-full max-w-72"
      dir="auto"
      maxLength={THREAD_TOPIC_TITLE_MAX_LENGTH}
      aria-label={gt`Topic name`}
      placeholder={gt`Topic name`}
      value={value}
      onChange={(event) => setValue(event.target.value.replace(/[\r\n]/g, " "))}
      onFocus={(event) => event.currentTarget.select()}
      onKeyDown={handleKeyDown}
      onBlur={() => {
        if (!settledRef.current) props.onCommit(value);
      }}
    />
  );
}

import { Combobox as ComboboxPrimitive } from "@base-ui/react/combobox";
import { groupIconFallbacks } from "@t3tools/client-runtime/state/project-grouping";
import type {
  EnvironmentId,
  EnvironmentMachineKind,
  ResolvedKeybindingsConfig,
} from "@t3tools/contracts";
import { T, useGT } from "gt-react";
import {
  CheckIcon,
  EllipsisIcon,
  FolderIcon,
  FolderPlusIcon,
  MinusIcon,
  PlusIcon,
  SettingsIcon,
} from "lucide-react";
import {
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  useReducer,
  useRef,
  useState,
} from "react";

import { useOrderWhileOpen } from "~/hooks/useOrderWhileOpen";
import { useProjectPin } from "~/hooks/useProjectGroupUpdate";
import { contextMenuSourceOf } from "~/contextMenuSource";
import { shortcutLabelForCommand } from "~/keybindings";
import type { SidebarProjectSnapshot } from "~/sidebarProjectGrouping";
import { textDirection } from "~/textDirection";
import { ProjectRowActions } from "../ProjectComboboxRow";
import { ProjectEnvironmentBadge } from "../ProjectEnvironmentBadge";
import { ProjectFavicon } from "../ProjectFavicon";
import { isProjectPinShortcut, ProjectPinButton } from "../ProjectPinButton";
import { ADD_PROJECT_SCOPE_ITEM_VALUE, reduceSidebarProjectScopeMenuState } from "../Sidebar.logic";
import { useVirtualizedCombobox, VirtualizedComboboxList } from "../VirtualizedComboboxList";
import { Button } from "../ui/button";
import {
  Combobox,
  ComboboxEmpty,
  ComboboxItem,
  ComboboxPopup,
  ComboboxSearchInput,
  ComboboxTrigger,
} from "../ui/combobox";
import { TooltipScrollDismissArea } from "../ui/tooltip";
import { SidebarHeaderIconButton } from "./SidebarThreadHeader";
import type { TopicMenuTarget } from "./topicMenu";
import { topicScopeKey } from "../Sidebar.topicScope.logic";
import {
  describeSidebarTopicScope,
  sidebarTopicScopeMenuRows,
  SidebarTopicScopeBadge,
  SidebarTopicScopeIcon,
  type SidebarTopicScopeMenu,
} from "./SidebarTopicScope";

const ALL_PROJECTS_SCOPE_VALUE = "all";

const EMPTY_PROJECT_GROUP_MAP: ReadonlyMap<string, SidebarProjectSnapshot> = new Map();
const EMPTY_STRING_SET: ReadonlySet<string> = new Set();

function identityKey(value: string) {
  return value;
}

function ProjectScopeRowIcon(props: {
  readonly isSelected: boolean;
  // Atelier fork: a project narrowed to some of its topics.
  readonly isPartial?: boolean;
  readonly children: ReactNode;
}) {
  return (
    <span className="relative flex shrink-0">
      {props.children}
      {props.isSelected || props.isPartial ? (
        <span className="pointer-events-none absolute -right-1 -bottom-1 grid size-3 place-items-center rounded-full bg-primary ring-2 ring-popover">
          {props.isSelected ? (
            <CheckIcon className="size-2 text-primary-foreground" strokeWidth={4} aria-hidden />
          ) : (
            <MinusIcon className="size-2 text-primary-foreground" strokeWidth={4} aria-hidden />
          )}
        </span>
      ) : null}
    </span>
  );
}

export interface SidebarProjectScopeMenuProps {
  readonly scopeGroups: readonly SidebarProjectSnapshot[];
  readonly scopedProjectGroups: readonly SidebarProjectSnapshot[];
  /** Projects picked whole. In the fork, a project narrowed to topics is in `topics.scope`. */
  readonly projectScopeKeys: readonly string[];
  readonly showProjectEnvironments: boolean;
  readonly primaryEnvironmentId: EnvironmentId | null;
  readonly environmentMachineById: ReadonlyMap<EnvironmentId, EnvironmentMachineKind>;
  readonly keybindings: ResolvedKeybindingsConfig;
  readonly onSetProjectScopeKeys: (keys: readonly string[]) => void;
  readonly onToggleProjectScopeKey: (key: string) => void;
  readonly onOpenProjectSettings: (projectGroup: SidebarProjectSnapshot) => void;
  readonly onOpenAddProject: () => void;
  /** Atelier fork: topics listed under their project, and picked with it. */
  readonly topics: SidebarTopicScopeMenu;
}

/**
 * Isolated sidebar project scope dropdown. Keeps transient open/search state and virtualized
 * list work out of `Sidebar` so opening or filtering never re-renders thread rows.
 */
export function SidebarProjectScopeMenu({
  scopeGroups,
  scopedProjectGroups,
  projectScopeKeys,
  showProjectEnvironments,
  primaryEnvironmentId,
  environmentMachineById,
  keybindings,
  onSetProjectScopeKeys,
  onToggleProjectScopeKey,
  onOpenProjectSettings,
  onOpenAddProject,
  topics,
}: SidebarProjectScopeMenuProps) {
  const gt = useGT();
  const [menuState, dispatchMenu] = useReducer(reduceSidebarProjectScopeMenuState, {
    open: false,
    query: "",
  });
  const [popupMounted, setPopupMounted] = useState(false);
  const hasPopupContent = menuState.open || popupMounted;
  const baseFilter = ComboboxPrimitive.useFilter();
  const { canPinProjectGroup, toggleProjectGroupPin } = useProjectPin();
  const combobox = useVirtualizedCombobox();
  // Safari may click after Ctrl+click opens settings; suppress that selection until the picker reopens.
  const suppressNextScopeChangeRef = useRef(false);
  // Atelier fork: set while the menu is open again after a topic's name dialog closed it.
  const [reopened, setReopened] = useState<{
    key: string;
    projectKey: string;
    scroll: boolean;
  } | null>(null);

  // Keeping string keys available while closed lets Base UI track selectedIndex before open
  // without allocating row maps or search sets.
  const baseKeys: readonly string[] = [
    ADD_PROJECT_SCOPE_ITEM_VALUE,
    ALL_PROJECTS_SCOPE_VALUE,
    ...scopeGroups.map((project) => project.projectKey),
  ];
  const projectGroupByScopeKey: ReadonlyMap<string, SidebarProjectSnapshot> = hasPopupContent
    ? new Map(scopeGroups.map((project) => [project.projectKey, project] as const))
    : EMPTY_PROJECT_GROUP_MAP;

  // Pinning from a row keeps rows in place while the menu is open.
  const orderedKeys = useOrderWhileOpen(baseKeys, identityKey, hasPopupContent);

  const projectScopeKeySet: ReadonlySet<string> = hasPopupContent
    ? new Set(projectScopeKeys)
    : EMPTY_STRING_SET;

  const normalizedQuery = hasPopupContent ? menuState.query.trim().normalize("NFC") : "";
  const filteredProjectKeys: readonly string[] =
    !hasPopupContent || normalizedQuery.length === 0
      ? orderedKeys
      : orderedKeys.filter((key) => {
          if (key === ALL_PROJECTS_SCOPE_VALUE || key === ADD_PROJECT_SCOPE_ITEM_VALUE) {
            return false;
          }
          const project = projectGroupByScopeKey.get(key);
          return (
            project !== undefined &&
            baseFilter.contains(project.displayName.normalize("NFC"), normalizedQuery)
          );
        });

  const projectLabelForKey = (key: string) => {
    if (key === ADD_PROJECT_SCOPE_ITEM_VALUE) return gt`Add project`;
    if (key === ALL_PROJECTS_SCOPE_VALUE) return gt`All projects`;
    return projectGroupByScopeKey.get(key)?.displayName ?? key;
  };

  // Atelier fork: topic rows follow their project's row. They are built only while the menu
  // shows; closed, the picked topics alone join the keys, so the selected one stays an item.
  const topicScope = topics.scope;
  const noTopicLabel = gt`No topic`;
  const topicRows = hasPopupContent
    ? sidebarTopicScopeMenuRows({
        topics,
        projectKeys: orderedKeys,
        shownProjectKeys: filteredProjectKeys,
        groupByKey: projectGroupByScopeKey,
        labelOf: projectLabelForKey,
        query: normalizedQuery,
        matches: (label, query) => baseFilter.contains(label.normalize("NFC"), query),
        noTopicLabel,
      })
    : null;
  const allKeys =
    topicRows?.allKeys ??
    (topicScope.topicKeys.length === 0 ? orderedKeys : [...orderedKeys, ...topicScope.topicKeys]);
  const openKeys = topicRows?.openKeys ?? orderedKeys;
  const filteredKeys = topicRows?.shownKeys ?? filteredProjectKeys;
  const topicPickOf = (key: string) => topicRows?.pickByKey.get(key) ?? null;
  const labelForKey = (key: string) =>
    topicRows?.topicByKey.get(key)?.label ?? projectLabelForKey(key);

  const scopeKeys =
    topicScope.topicKeys.length === 0
      ? projectScopeKeys
      : [...projectScopeKeys, ...topicScope.topicKeys];
  const selectedKey =
    scopeKeys.length > 1
      ? null
      : (allKeys.find((key) => key === (scopeKeys[0] ?? ALL_PROJECTS_SCOPE_VALUE)) ??
        ALL_PROJECTS_SCOPE_VALUE);

  const revealedIndex =
    reopened === null || !reopened.scroll
      ? -1
      : // A topic just made can reach the list after the menu opens; its project row is close.
        openKeys.includes(reopened.key)
        ? openKeys.indexOf(reopened.key)
        : openKeys.indexOf(reopened.projectKey);
  const initialSelectedIndex =
    revealedIndex >= 0
      ? revealedIndex
      : hasPopupContent && scopeKeys.length > 0
        ? openKeys.indexOf(scopeKeys[0]!)
        : -1;

  const pinShortcutLabel = hasPopupContent
    ? shortcutLabelForCommand(keybindings, "thread.pin")
    : null;

  const handleProjectSettings = (
    event: ReactMouseEvent<HTMLElement> | ReactKeyboardEvent<HTMLInputElement>,
    projectGroup: SidebarProjectSnapshot,
  ) => {
    event.preventDefault();
    event.stopPropagation();
    suppressNextScopeChangeRef.current = true;
    combobox.clearHighlight();
    dispatchMenu({ type: "project-settings-opened" });
    setReopened(null);
    onOpenProjectSettings(projectGroup);
  };

  // Atelier fork: a name dialog closes the menu, which opens again on the topic once it closes.
  // Without a query only picked projects list their topics, so others search for its name.
  const reopenOnTopic = (row: { key: string; projectKey: string; title: string | null }) => {
    suppressNextScopeChangeRef.current = false;
    const listed = row.title === null || topicScope.projectKeys.includes(row.projectKey);
    setReopened({ key: row.key, projectKey: row.projectKey, scroll: listed });
    // Base UI keeps the closed menu's selected row for the open; drop it a frame earlier.
    requestAnimationFrame(() => {
      setPopupMounted(true);
      dispatchMenu({ type: "open-changed", open: true });
      if (!listed && row.title !== null) dispatchMenu({ type: "query-changed", query: row.title });
    });
  };

  // Atelier fork: a topic row's menu, opened like a project row's settings so the pick stays.
  const handleTopicMenu = (
    event: ReactMouseEvent<HTMLElement> | ReactKeyboardEvent<HTMLInputElement>,
    target: TopicMenuTarget & { readonly projectKey: string },
    anchor: Element | null,
  ) => {
    event.preventDefault();
    event.stopPropagation();
    suppressNextScopeChangeRef.current = true;
    const isPointer = "clientX" in event && event.type !== "click";
    const bounds = (anchor ?? event.currentTarget).getBoundingClientRect();
    const position = isPointer
      ? { x: event.clientX, y: event.clientY }
      : { x: bounds.left, y: bounds.bottom };
    const source = "clientX" in event ? contextMenuSourceOf(event) : "keyboard";
    void topics
      .onTopicMenu(target, position, source, {
        onChoose: (choice) => {
          // A choice can wait on the server, as Disband does; the next pick is the user's own.
          suppressNextScopeChangeRef.current = false;
          // These leave the list: a new draft opens, or the name dialog takes focus.
          if (choice === "new-thread" || choice === "rename") {
            dispatchMenu({ type: "open-changed", open: false });
            setReopened(null);
          }
        },
      })
      .then((outcome) => {
        if (outcome?.choice !== "rename") return;
        reopenOnTopic({
          key: topicScopeKey(target.environmentId, target.topic.id),
          projectKey: target.projectKey,
          title: outcome.title ?? target.topic.title,
        });
      })
      .finally(() => {
        suppressNextScopeChangeRef.current = false;
      });
  };

  const handleNewTopic = (
    event: ReactMouseEvent<HTMLElement>,
    projectRef: NonNullable<ReturnType<typeof topics.newTopicTarget>>,
    projectKey: string,
  ) => {
    event.preventDefault();
    event.stopPropagation();
    suppressNextScopeChangeRef.current = true;
    combobox.clearHighlight();
    dispatchMenu({ type: "open-changed", open: false });
    setReopened(null);
    void topics.onNewTopic(projectRef).then((created) =>
      reopenOnTopic(
        created === null
          ? { key: projectKey, projectKey, title: null }
          : {
              key: topicScopeKey(projectRef.environmentId, created.topicId),
              projectKey,
              title: created.title,
            },
      ),
    );
  };

  const commitKeySelection = (key: string) => {
    if (key === ADD_PROJECT_SCOPE_ITEM_VALUE) {
      dispatchMenu({ type: "open-changed", open: false });
      setReopened(null);
      onOpenAddProject();
      return;
    }
    if (key === ALL_PROJECTS_SCOPE_VALUE) {
      onSetProjectScopeKeys([]);
    } else {
      onSetProjectScopeKeys([key]);
    }
  };

  const listExtraData = {
    projectScopeKeys,
    topicScope,
    topicIndexes: topics.indexes,
    showProjectEnvironments,
    primaryEnvironmentId,
    environmentMachineById,
    pinShortcutLabel,
    scopeGroups,
  };

  return (
    <Combobox
      items={allKeys}
      filteredItems={filteredKeys}
      autoHighlight
      virtualized
      itemToStringLabel={labelForKey}
      open={menuState.open}
      onOpenChange={(open, eventDetails) => {
        if (eventDetails.isCanceled) return;
        if (open) {
          suppressNextScopeChangeRef.current = false;
          setPopupMounted(true);
        }
        setReopened(null);
        if (!open) combobox.clearHighlight();
        dispatchMenu({ type: "open-changed", open });
      }}
      onOpenChangeComplete={(open) => {
        if (!open) setPopupMounted(false);
      }}
      onItemHighlighted={(key, eventDetails) => {
        combobox.onItemHighlighted(menuState.open, key, eventDetails);
      }}
      // Atelier fork: opening highlights the selected row and scrolls to it; a reopen leaves it
      // out, as two picks do, so the list stays on the topic.
      value={reopened === null ? selectedKey : null}
      onValueChange={(key, eventDetails) => {
        if (suppressNextScopeChangeRef.current) {
          suppressNextScopeChangeRef.current = false;
          return;
        }
        if (!key) return;
        const topicPick = topicPickOf(key);
        if (
          key !== ADD_PROJECT_SCOPE_ITEM_VALUE &&
          key !== ALL_PROJECTS_SCOPE_VALUE &&
          eventDetails.event instanceof MouseEvent &&
          eventDetails.event.shiftKey
        ) {
          // Canceling skips Base UI's commit, which would freeze the search query, and its close.
          eventDetails.cancel();
          if (topicPick) topics.onToggle(topicPick);
          else onToggleProjectScopeKey(key);
          return;
        }
        if (topicPick) topics.onPick(topicPick);
        else commitKeySelection(key);
      }}
    >
      <ComboboxTrigger
        render={
          <SidebarHeaderIconButton
            label={
              scopedProjectGroups.length > 0
                ? gt`Projects: ${{
                    projects:
                      topicScope.topicKeys.length === 0
                        ? scopedProjectGroups.map((project) => project.displayName).join(", ")
                        : describeSidebarTopicScope(topicScope, scopedProjectGroups, noTopicLabel),
                  }}`
                : gt`Projects`
            }
          />
        }
      >
        {scopedProjectGroups.length > 1 ? (
          <span className="flex shrink-0">
            {scopedProjectGroups.slice(0, 2).map((project, index) => (
              <span
                key={project.projectKey}
                className={
                  index === 0 ? "flex" : "-ml-1 flex rounded-[25%] bg-sidebar ring-2 ring-sidebar"
                }
              >
                <ProjectFavicon
                  project={project}
                  fallbackProjects={groupIconFallbacks(project.memberProjects, project)}
                  className="size-3.5"
                />
              </span>
            ))}
          </span>
        ) : scopedProjectGroups[0] ? (
          <span className="flex shrink-0">
            <ProjectFavicon
              project={scopedProjectGroups[0]}
              fallbackProjects={groupIconFallbacks(
                scopedProjectGroups[0].memberProjects,
                scopedProjectGroups[0],
              )}
              className="size-4"
            />
          </span>
        ) : (
          <FolderIcon className="size-4" />
        )}
        {topicScope.topicKeys.length > 0 ? <SidebarTopicScopeBadge /> : null}
      </ComboboxTrigger>
      {/* Refocusing the trigger after a pointer close shows its focus ring and opens its tooltip. */}
      <ComboboxPopup
        align="start"
        collisionAvoidance={{ side: "flip", align: "shift" }}
        className="w-[min(18rem,var(--available-width))] overflow-hidden"
        finalFocus={(closeType) => closeType === "keyboard"}
        render={<TooltipScrollDismissArea holdPositionOnExit />}
      >
        <ComboboxSearchInput
          aria-label={gt`Search projects`}
          placeholder={gt`Search projects...`}
          value={menuState.query}
          onKeyDown={(event) => {
            if (event.defaultPrevented || event.nativeEvent.isComposing || event.keyCode === 229) {
              return;
            }
            const scopeKey = combobox.getHighlightedKey();
            const project = scopeKey ? projectGroupByScopeKey.get(scopeKey) : null;
            // The thread pin shortcut pins the highlighted project here.
            if (
              project &&
              canPinProjectGroup(project) &&
              isProjectPinShortcut(event, keybindings)
            ) {
              event.preventDefault();
              event.stopPropagation();
              toggleProjectGroupPin(project);
              return;
            }
            if (event.ctrlKey || event.altKey || event.metaKey) return;
            if (event.shiftKey && event.key === "Enter") {
              const topicPick = scopeKey ? topicPickOf(scopeKey) : null;
              if (!project && !topicPick) return;
              event.preventDefault();
              if (topicPick) topics.onToggle(topicPick);
              else if (project) onToggleProjectScopeKey(project.projectKey);
              return;
            }
            if (event.key !== "ContextMenu" && !(event.shiftKey && event.key === "F10")) {
              return;
            }
            if (project) {
              handleProjectSettings(event, project);
              return;
            }
            const topicRow = scopeKey ? topicRows?.topicByKey.get(scopeKey) : undefined;
            if (topicRow?.topic && topicRow.environmentId) {
              handleTopicMenu(
                event,
                {
                  environmentId: topicRow.environmentId,
                  topic: topicRow.topic,
                  projectKey: topicRow.projectKey,
                },
                document.querySelector('[role="option"][data-highlighted]'),
              );
            }
          }}
          onChange={(event) => {
            dispatchMenu({
              type: "query-changed",
              query: event.target.value,
            });
          }}
        />
        <ComboboxEmpty>
          <T>No matching projects.</T>
        </ComboboxEmpty>
        <VirtualizedComboboxList
          items={filteredKeys}
          controller={combobox}
          extraData={listExtraData}
          initialSelectedIndex={initialSelectedIndex}
          searchQuery={menuState.query}
          aria-multiselectable
          renderItem={(key, index) => {
            const label = labelForKey(key);
            if (key === ADD_PROJECT_SCOPE_ITEM_VALUE) {
              return (
                <ComboboxItem
                  key={key}
                  index={index}
                  aria-posinset={index + 1}
                  aria-setsize={filteredKeys.length}
                  hideIndicator
                  value={key}
                >
                  <FolderPlusIcon className="size-4 shrink-0" />
                  <span className="min-w-0 truncate text-sm">{label}</span>
                  {/* Keeps "Add project" as tall as the project rows. */}
                  <span className="ml-auto size-7 shrink-0 sm:size-6" />
                </ComboboxItem>
              );
            }
            const topic = topicRows?.topicByKey.get(key);
            if (topic) {
              const isSelected = topicScope.topicKeys.includes(key);
              const menuTarget =
                topic.topic !== null && topic.environmentId !== null
                  ? {
                      environmentId: topic.environmentId,
                      topic: topic.topic,
                      projectKey: topic.projectKey,
                    }
                  : null;
              return (
                <ComboboxItem
                  key={key}
                  index={index}
                  aria-posinset={index + 1}
                  aria-setsize={filteredKeys.length}
                  hideIndicator
                  value={key}
                  aria-selected={isSelected}
                  data-selected={undefined}
                  onContextMenu={(event) => {
                    if (menuTarget) handleTopicMenu(event, menuTarget, null);
                  }}
                >
                  {/* Indents the topic under its project. */}
                  <span aria-hidden className="w-2 shrink-0" />
                  <ProjectScopeRowIcon isSelected={isSelected}>
                    <SidebarTopicScopeIcon topic={topic.topic} />
                  </ProjectScopeRowIcon>
                  <span
                    className="min-w-0 truncate text-sm"
                    dir={topic.topic === null ? undefined : textDirection(label)}
                  >
                    {label}
                  </span>
                  {topic.projectLabel !== null ? (
                    <span className="min-w-0 shrink truncate text-muted-foreground text-xs">
                      {topic.projectLabel}
                    </span>
                  ) : null}
                  {menuTarget ? (
                    <span className="ml-auto flex shrink-0 pointer-fine:invisible pointer-fine:in-data-highlighted:visible">
                      <Button
                        size="icon-xs"
                        variant="ghost-muted"
                        tabIndex={-1}
                        aria-hidden="true"
                        title={gt`Topic actions for ${{ topic: label }}`}
                        onPointerDown={(event) => event.stopPropagation()}
                        onClick={(event) => handleTopicMenu(event, menuTarget, event.currentTarget)}
                      >
                        <EllipsisIcon className="size-3.5" />
                      </Button>
                    </span>
                  ) : (
                    <span className="ml-auto size-7 shrink-0 sm:size-6" />
                  )}
                </ComboboxItem>
              );
            }
            const project = projectGroupByScopeKey.get(key) ?? null;
            const isSelected = project ? projectScopeKeySet.has(key) : scopeKeys.length === 0;
            const newTopicTarget = project ? topics.newTopicTarget(project) : null;
            return (
              <ComboboxItem
                key={key}
                index={index}
                aria-posinset={index + 1}
                aria-setsize={filteredKeys.length}
                hideIndicator
                value={key}
                aria-selected={isSelected}
                // The icon badge marks selection; Base UI's single value would shade one row.
                data-selected={undefined}
                onContextMenu={(event) => {
                  if (project) handleProjectSettings(event, project);
                }}
              >
                <ProjectScopeRowIcon
                  isSelected={isSelected}
                  isPartial={project !== null && topicScope.topicKeysByProject.has(key)}
                >
                  {project ? (
                    <ProjectFavicon
                      project={project}
                      fallbackProjects={groupIconFallbacks(project.memberProjects, project)}
                      className="size-4 shrink-0"
                      defer
                    />
                  ) : (
                    <FolderIcon className="size-4 shrink-0" />
                  )}
                </ProjectScopeRowIcon>
                <span
                  className="min-w-0 truncate text-sm"
                  dir={project ? textDirection(label) : undefined}
                >
                  {label}
                </span>
                {project && showProjectEnvironments ? (
                  <ProjectEnvironmentBadge
                    group={project}
                    primaryEnvironmentId={primaryEnvironmentId}
                    machineByEnvironmentId={environmentMachineById}
                  />
                ) : null}
                {project ? (
                  <ProjectRowActions
                    pin={
                      canPinProjectGroup(project) ? (
                        <ProjectPinButton
                          name={project.displayName}
                          pinned={project.pinned}
                          shortcutLabel={pinShortcutLabel}
                          onToggle={() => toggleProjectGroupPin(project)}
                        />
                      ) : null
                    }
                    settings={
                      <>
                        {newTopicTarget ? (
                          <Button
                            size="icon-xs"
                            variant="ghost-muted"
                            tabIndex={-1}
                            aria-hidden="true"
                            title={gt`New topic in ${{ project: project.displayName }}`}
                            onPointerDown={(event) => event.stopPropagation()}
                            onClick={(event) =>
                              handleNewTopic(event, newTopicTarget, project.projectKey)
                            }
                          >
                            <PlusIcon className="size-3.5" />
                          </Button>
                        ) : null}
                        <Button
                          size="icon-xs"
                          variant="ghost-muted"
                          tabIndex={-1}
                          aria-hidden="true"
                          title={gt`Project settings for ${{ project: project.displayName }}`}
                          onPointerDown={(event) => event.stopPropagation()}
                          onClick={(event) => {
                            handleProjectSettings(event, project);
                          }}
                        >
                          <SettingsIcon className="size-3.5" />
                        </Button>
                      </>
                    }
                  />
                ) : (
                  // Keeps "All projects" as tall as the project rows.
                  <span className="ml-auto size-7 shrink-0 sm:size-6" />
                )}
              </ComboboxItem>
            );
          }}
        />
        <p className="shrink-0 border-t px-3 py-1.5 text-muted-foreground text-xs">
          <T>Shift-click or Shift+Enter to select several</T>
        </p>
      </ComboboxPopup>
    </Combobox>
  );
}

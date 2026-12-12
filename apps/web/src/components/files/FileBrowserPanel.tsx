import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { contextMenuSourceOf } from "../../contextMenuSource";
import { m } from "~/i18n/messages";
import { RefreshIcon } from "~/components/ui/refresh-icon";
import type {
  ContextMenuItem as TreeContextMenuItem,
  ContextMenuOpenContext as TreeContextMenuOpenContext,
  FileTreeRenameEvent,
} from "@pierre/trees";
import {
  type ContextMenuItem,
  type ContextMenuSource,
  type EnvironmentId,
  type ProjectEntry,
  type ScopedThreadRef,
  PROJECT_SEARCH_SCOPE_LOCAL_CHANGES,
  projectEntryNameProblem,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { FileTree, useFileTree, useFileTreeSearch, useFileTreeSelector } from "@pierre/trees/react";
import { settlePromise } from "@t3tools/client-runtime/state/runtime";
import { serializeComposerFileLink } from "@t3tools/shared/composerTrigger";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Cause from "effect/Cause";
import { T, useGT, useMessages, plural, part } from "gt-react";
import { ChevronsDownUpIcon, ChevronsUpDownIcon, FilePlusIcon, FolderPlusIcon } from "lucide-react";
import {
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type Ref,
  useEffect,
  useEffectEvent,
  useInsertionEffect,
  useRef,
  useState,
} from "react";

import { Button } from "~/components/ui/button";
import { InputGroup, InputGroupInput } from "~/components/ui/input-group";
import { toastManager } from "~/components/ui/toast";
import { useComposerHandleContext } from "~/composerHandleContext";
import { writeTextToClipboard } from "~/hooks/useCopyToClipboard";
import { useStableCallback } from "~/hooks/useStableCallback";
import { useTheme } from "~/hooks/useTheme";
import { useWorkspaceMutationRefresh } from "~/hooks/useWorkspaceMutationRefresh";
import { useFileContextMenu, type FileContextMenuAction } from "~/fileContextMenu";
import { readLocalApi } from "~/localApi";
import { T3_PIERRE_ICONS } from "~/pierre-icons";
import {
  PIERRE_TREE_UNSAFE_CSS,
  pierreTreeStyle,
  titleClippedPierreTreeRow,
} from "~/pierre-tree-theme";

import {
  createFileEntry,
  deleteFileEntry,
  fileEntryActionRunning,
  type FileEntryWorkspace,
  parentFolder,
  renameFileEntry,
} from "./fileEntryActions";
import { joinHostPath } from "./filePath";
import { isMarkdownPreviewFile } from "./filePreviewMode";
import { createFileTreeDragMentionController } from "./fileTreeDragMention";
import {
  areAllDirectoriesExpanded,
  coalesceReentrantCalls,
  onlyChildren,
  readExpandedDirectories,
  setAllDirectoriesExpanded,
  writeExpandedDirectories,
} from "./fileTreeExpansion";
import {
  buildFileTreePathUpdates,
  movedTreePaths,
  shouldRebuildFileTree,
} from "./fileTreePathReconciliation";
import { loadFileAncestors } from "./loadFileAncestors";
import { useDirectoryEntries } from "./useDirectoryEntries";
import { useFileDownload } from "./useFileDownload";
import { useProjectPathSearch } from "~/state/queries";
import { type FileTabMode, useRightPanelStore } from "~/rightPanelStore";
import { projectEnvironment } from "~/state/projects";
import { isMacPlatform } from "~/lib/utils";
import { useOwnerWindow } from "~/lib/ownerWindow";
import { type PreviewAction, subscribePreviewAction } from "../preview/previewActionBus";
import { SharedTooltipTrigger } from "~/components/ui/shared-tooltip";

interface FileBrowserPanelProps {
  environmentId: EnvironmentId;
  cwd: string;
  projectName: string;
  selectedPath: string | null;
  selectedPathRevealId: number;
  onOpenFile: (relativePath: string, tabMode?: FileTabMode) => void;
  onOpenFilePreview?: (relativePath: string) => void;
  /** Host-folder entries use absolute paths. Avoid full traversal: disable expand-all and search only
   * loaded folders. */
  hostFolder?: boolean;
  onRefreshSelectedFile?: () => void;
  workspaceMutationId: string | null;
  answersPanelFind?: boolean;
  /** Atelier fork: the panel whose file tabs follow renames; without it entries are read-only. */
  threadRef?: ScopedThreadRef | undefined;
}

// Atelier fork: the name a new entry's row starts with. Whitespace, so committing it unchanged
// counts as an empty name and drops the row, as Esc does.
const NEW_ENTRY_PLACEHOLDER = "\u2002";

type EntryAction = "new-file" | "new-folder" | "rename" | "delete";

function treePath(entry: ProjectEntry): string {
  return entry.kind === "directory" ? `${entry.path}/` : entry.path;
}

function RefreshFilesButton(props: { isPending: boolean; onRefresh: () => void }) {
  const gt = useGT();
  return (
    <SharedTooltipTrigger
      render={
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label={gt`Refresh workspace files`}
          onClick={props.onRefresh}
        />
      }
      label={props.isPending ? gt`Refreshing…` : gt`Refresh files`}
    >
      <RefreshIcon refreshing={props.isPending} />
    </SharedTooltipTrigger>
  );
}

function NewEntryButton(props: { label: string; icon: ReactNode; onClick: () => void }) {
  return (
    <SharedTooltipTrigger
      render={
        <Button
          type="button"
          variant="ghost"
          size="icon-xs"
          aria-label={props.label}
          onClick={props.onClick}
        />
      }
      label={props.label}
    >
      {props.icon}
    </SharedTooltipTrigger>
  );
}

function FileSearchField({
  ref,
  ...props
}: {
  ariaLabel: string;
  name: string;
  onClose: () => void;
  onValueChange: (value: string) => void;
  ref: Ref<HTMLInputElement>;
  value: string;
}) {
  const gt = useGT();
  return (
    <InputGroup variant="ghost" className="h-7 min-w-0 flex-1">
      {/* Native search inputs clear on Escape even during IME composition. */}
      <InputGroupInput
        ref={ref}
        type="text"
        role="searchbox"
        name={props.name}
        size="sm"
        value={props.value}
        aria-label={props.ariaLabel}
        placeholder={gt`Search files`}
        data-workspace-focus-default
        spellCheck={false}
        onChange={(event) => props.onValueChange(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== "Escape" || event.nativeEvent.isComposing || event.keyCode === 229)
            return;
          if (props.value || event.repeat) {
            event.preventDefault();
            event.stopPropagation();
            if (props.value) props.onClose();
            return;
          }
          props.onClose();
          event.currentTarget.blur();
        }}
      />
    </InputGroup>
  );
}

function buildTreeEntries(
  directoryEntries: readonly ProjectEntry[],
  searchEntries: readonly ProjectEntry[],
  searchPending: boolean,
  query: string,
  // Atelier fork: where search covers changed files only, folders browsed before would match too.
  // While a search runs, the previous one's matches stay.
  searchOnly = false,
) {
  const searching = query.trim() !== "";
  const result = new Map(
    searching && searchOnly ? [] : directoryEntries.map((entry) => [entry.path, entry]),
  );
  if (searching && (searchOnly || !searchPending)) {
    for (const entry of searchEntries) {
      if (!result.has(entry.path)) result.set(entry.path, entry);
      const segments = entry.path.split("/");
      for (let index = 1; index < segments.length; index++) {
        const path = segments.slice(0, index).join("/");
        if (!result.has(path)) result.set(path, { path, kind: "directory" });
      }
    }
  }
  const entries = [...result.values()];
  const entryKinds: ReadonlyMap<string, ProjectEntry["kind"]> = new Map(
    entries.map((entry) => [entry.path, entry.kind] as const),
  );
  const treePaths = entries.map(treePath);
  const directories = entries.filter((entry) => entry.kind === "directory");
  const directoryPaths = directories.map(treePath);
  // Expanding a folder lists it, and an ignored one such as `node_modules` can hold tens of
  // thousands, so expand all skips ignored folders. They still open by hand.
  const expandableDirectoryPaths = directories.filter((entry) => !entry.ignored).map(treePath);
  return { entries, entryKinds, treePaths, directoryPaths, expandableDirectoryPaths };
}

// A symlink to its own parent lists itself as an only child without end.
const MAX_FOLDERS_OPENED_WITH_PARENT = 16;

export default function FileBrowserPanel({
  environmentId,
  cwd,
  projectName,
  selectedPath,
  selectedPathRevealId,
  onOpenFile,
  onOpenFilePreview,
  onRefreshSelectedFile,
  workspaceMutationId,
  hostFolder = false,
  answersPanelFind = false,
  threadRef,
}: FileBrowserPanelProps) {
  const panelPath = (relativePath: string) =>
    hostFolder ? joinHostPath(cwd, relativePath) : relativePath;
  const gt = useGT();
  const messages = useMessages();
  const { resolvedTheme } = useTheme();
  const composerRef = useComposerHandleContext();
  const fileContextMenu = useFileContextMenu(environmentId);
  const downloadFile = useFileDownload(environmentId);
  const {
    entries: directoryEntries,
    load,
    refresh,
    revalidate,
    moveLocally,
    refreshWithin,
    addLocally,
    removeLocally,
    isListed,
    isInListing,
    ready,
    error,
    isPending,
    loadingDirectories,
    treeWalkUnavailable,
    searchScope,
  } = useDirectoryEntries(environmentId, cwd);
  const [query, setQuery] = useState("");
  const rebuildingTreeRef = useRef(false);
  const [expandAll, setExpandAll] = useState(false);
  const pathSearch = useProjectPathSearch(
    { environmentId, cwd: hostFolder ? null : cwd, query: query.trim().slice(0, 256) },
    200,
    undefined,
    messages,
  );
  const searchesLocalChanges =
    pathSearch.localChangesOnly ||
    (!hostFolder && searchScope === PROJECT_SEARCH_SCOPE_LOCAL_CHANGES && !pathSearch.unavailable);
  const { entries, entryKinds, treePaths, directoryPaths, expandableDirectoryPaths } =
    buildTreeEntries(
      directoryEntries,
      pathSearch.entries,
      pathSearch.isPending,
      query,
      searchesLocalChanges,
    );
  const hidingBrowsedFolders = searchesLocalChanges && query.trim() !== "";
  const entryKindsRef = useRef(entryKinds);
  const previousTreePathsRef = useRef<readonly string[] | null>(null);
  const syncingSelectionRef = useRef(false);
  const treeSelectionPathRef = useRef<string | null>(null);
  const handledRevealRef = useRef<{ path: string; revealId: number } | null>(null);
  // Tree path of the revealed row. Folders restored or loaded later insert rows above it, so each
  // path update scrolls to it again until the user takes over the scroll position.
  const followedRevealRef = useRef<string | null>(null);

  // Shadow-DOM row rects are unreliable; capture the composed contextmenu event's viewport position.
  const contextMenuPointerRef = useRef<{
    x: number;
    y: number;
    at: number;
    source: ContextMenuSource;
  } | null>(null);

  // Atelier fork: create, rename and delete entries, on the machine that hosts the workspace.
  const canWriteEntries = useAtomValue(
    projectEnvironment.renameEntry.permissionAtom(environmentId),
  );
  const entryWorkspace: FileEntryWorkspace | null =
    // Not before the first listing: its rebuild of the tree would drop a name being typed.
    threadRef && !hostFolder && canWriteEntries && ready ? { environmentId, cwd, threadRef } : null;
  // Set once the tree exists; the tree's own options call these handlers.
  const treeModelRef = useRef<ReturnType<typeof useFileTree>["model"] | null>(null);
  const pendingCreateRef = useRef<{
    readonly placeholder: string;
    readonly parentPath: string;
    readonly kind: "file" | "directory";
  } | null>(null);
  const treeEntryPath = (path: string, isFolder: boolean) => (isFolder ? `${path}/` : path);
  // Renaming selects its row; that selection must not open the file and swap the tree away, and
  // must not stay behind either, or the next click on the row would not open it.
  const withoutOpeningRenamedRow = (
    model: ReturnType<typeof useFileTree>["model"],
    start: () => void,
  ) => {
    const selectedBefore = new Set(model.getSelectedPaths());
    syncingSelectionRef.current = true;
    start();
    // After the whole event: a microtask would run between our capture listener and the tree's.
    setTimeout(() => {
      for (const selected of model.getSelectedPaths())
        if (!selectedBefore.has(selected)) model.getItem(selected)?.deselect();
      syncingSelectionRef.current = false;
    }, 0);
  };
  const startRenamingRow = (
    model: ReturnType<typeof useFileTree>["model"],
    path: string,
    removeIfCanceled = false,
  ) => {
    let started = false;
    withoutOpeningRenamedRow(model, () => {
      started = model.startRenaming(path, { removeIfCanceled });
    });
    return started;
  };

  // One action at a time: the tree shows a rename or a new entry before the server answers.
  const actionRunning = () => entryWorkspace !== null && fileEntryActionRunning(entryWorkspace);
  const showActionRunning = () =>
    toastManager.add({
      type: "info",
      title: gt`Another change is still running`,
      description: gt`Try again when it finishes.`,
    });

  const showEntryError = (title: string, description: string) =>
    toastManager.add({ type: "error", title, description });

  // Resolved after each tree sync, once a listing that arrived has reached the tree.
  const treeSyncWaitersRef = useRef<Array<() => void>>([]);
  /**
   * Renaming or naming a new entry closes the search, and a row only the search supplied goes
   * with it, so the row's folders are read from disk into the tree first. A folder listed before
   * the row appeared on disk is read again. With `listed`, the row's own folder is read too.
   * Says why when the row cannot be shown: a folder that could not be read, or a row gone.
   */
  const readRowIntoTree = async (
    path: string,
    options: { readonly listed?: boolean } = {},
  ): Promise<string | null> => {
    const reachable =
      directoryEntries.some((entry) => entry.path === path) && (!options.listed || isListed(path));
    if (reachable) return null;
    const segments = path.split("/");
    const folders = segments.map((_, index) => segments.slice(0, index).join("/"));
    if (options.listed) folders.push(path);
    for (const folder of folders) await load(folder, true);
    // A failed read changes no listing, so no tree sync would come.
    const unread = folders.find((folder) => !isListed(folder));
    if (unread !== undefined)
      return gt`Couldn't read the folder ${{ name: unread.slice(unread.lastIndexOf("/") + 1) || projectName }}.`;
    if (!isInListing(path))
      return gt`'${{ name: path.slice(path.lastIndexOf("/") + 1) }}' no longer exists.`;
    await new Promise<void>((resolve) => treeSyncWaitersRef.current.push(resolve));
    return null;
  };
  const startCreate = useStableCallback(async (parentPath: string, kind: "file" | "directory") => {
    let model = treeModelRef.current;
    if (!entryWorkspace || !model) return;
    if (actionRunning()) {
      showActionRunning();
      return;
    }
    if (parentPath) {
      const parent = model.getItem(`${parentPath}/`);
      if (parent && "expand" in parent) parent.expand();
      // A listing that lands while the name is typed would redraw the row and end the edit.
      const problem = await readRowIntoTree(parentPath, { listed: true });
      if (problem !== null) {
        showEntryError(
          kind === "file" ? gt`Couldn't create a file` : gt`Couldn't create a folder`,
          problem,
        );
        return;
      }
      model = treeModelRef.current;
      if (!model) return;
    }
    const placeholder = parentPath
      ? `${parentPath}/${NEW_ENTRY_PLACEHOLDER}`
      : NEW_ENTRY_PLACEHOLDER;
    const treePlaceholder = treeEntryPath(placeholder, kind === "directory");
    // A row left from an earlier attempt would make the tree refuse the new one.
    if (model.getItem(treePlaceholder))
      model.remove(treePlaceholder, kind === "directory" ? { recursive: true } : undefined);
    model.add(treePlaceholder);
    pendingCreateRef.current = { placeholder, parentPath, kind };
    if (!startRenamingRow(model, treePlaceholder, true)) {
      pendingCreateRef.current = null;
      model.remove(treePlaceholder, kind === "directory" ? { recursive: true } : undefined);
    }
  });

  const handleTreeRename = useStableCallback(
    ({ sourcePath, destinationPath, isFolder }: FileTreeRenameEvent) => {
      const pending = pendingCreateRef.current;
      const creating = pending !== null && sourcePath === pending.placeholder;
      if (creating) pendingCreateRef.current = null;
      const name = destinationPath.slice(destinationPath.lastIndexOf("/") + 1);
      // The tree moves its row right after this returns; a refused name puts it back.
      const undo = () =>
        queueMicrotask(() => {
          const model = treeModelRef.current;
          if (!model) return;
          if (creating)
            model.remove(
              treeEntryPath(destinationPath, isFolder),
              isFolder ? { recursive: true } : undefined,
            );
          else
            model.move(
              treeEntryPath(destinationPath, isFolder),
              treeEntryPath(sourcePath, isFolder),
            );
        });
      const workspace = entryWorkspace;
      if (!workspace) {
        undo();
        return;
      }
      if (actionRunning()) {
        undo();
        showActionRunning();
        return;
      }
      const problem = projectEntryNameProblem(name);
      if (problem !== null) {
        undo();
        showEntryError(
          creating ? gt`Couldn't create ${{ name }}` : gt`Couldn't rename ${{ name }}`,
          problem === "too_long"
            ? gt`A name can't be longer than 255 characters.`
            : gt`A name can't be . or .. or contain / or \\.`,
        );
        return;
      }
      // The listing and the tree's baseline take the same step, so the next sync changes nothing.
      const previous = previousTreePathsRef.current ?? [];
      if (creating) {
        addLocally({ path: destinationPath, kind: isFolder ? "directory" : "file" });
        previousTreePathsRef.current = [...previous, treeEntryPath(destinationPath, isFolder)];
      } else {
        moveLocally(sourcePath, destinationPath, isFolder);
        previousTreePathsRef.current = movedTreePaths(previous, sourcePath, destinationPath);
      }
      void (async () => {
        if (creating) {
          const outcome = await createFileEntry(
            workspace,
            { parentPath: pending.parentPath, name, kind: pending.kind },
            messages,
          );
          if (outcome._tag === "failed") {
            // Shown at once, the row must not stay to stand for an entry by that name on disk.
            removeLocally(destinationPath);
            showEntryError(gt`Couldn't create ${{ name }}`, outcome.message);
          }
          // In the panel that asked, even if another thread is shown by now.
          else if (outcome._tag === "done" && pending.kind === "file")
            useRightPanelStore.getState().openFile(workspace.threadRef, outcome.value);
        } else {
          const sourceName = sourcePath.slice(sourcePath.lastIndexOf("/") + 1);
          const outcome = await renameFileEntry(workspace, sourcePath, name, messages);
          if (outcome._tag === "failed") {
            // The new name may be another folder on disk; the next listings say what each holds.
            moveLocally(destinationPath, sourcePath, isFolder);
            if (isFolder) refreshWithin(sourcePath);
            showEntryError(gt`Couldn't rename ${{ name: sourceName }}`, outcome.message);
          }
          if (outcome._tag === "done") {
            if (isFolder) refreshWithin(destinationPath);
            if (outcome.value.vcsRenameUnrecorded)
              toastManager.add({
                type: "warning",
                title: gt`Renamed on disk`,
                description: gt`Your VCS plugin has no rename command, so you may need to record the rename yourself.`,
              });
            if (outcome.value.unsavedPaths.length > 0)
              toastManager.add({
                type: "warning",
                title: gt`Renamed, but edits weren't saved`,
                description: gt`${plural(
                  { count: outcome.value.unsavedPaths.length },
                  {
                    one: part`Edits to ${{ count: outcome.value.unsavedPaths.length }} file are kept open but could not be saved.`,
                    other: part`Edits to ${{ count: outcome.value.unsavedPaths.length }} files are kept open but could not be saved.`,
                  },
                )}`,
              });
          }
        }
        // The folder as it is on disk now, whatever the action managed to do.
        void load(parentFolder(destinationPath), true);
      })();
    },
  );

  const canRenameEntries = useStableCallback(() => entryWorkspace !== null);

  const handleTreeRenameError = useStableCallback((error: string) => {
    // The tree keeps a new entry's row after a name it refuses; nothing will be created there.
    // A row Esc already removed means the error is about a rename.
    const pendingCreate = pendingCreateRef.current;
    pendingCreateRef.current = null;
    const pending =
      pendingCreate &&
      treeModelRef.current?.getItem(
        treeEntryPath(pendingCreate.placeholder, pendingCreate.kind === "directory"),
      )
        ? pendingCreate
        : null;
    if (pending) {
      const placeholder = treeEntryPath(pending.placeholder, pending.kind === "directory");
      queueMicrotask(() => {
        if (treeModelRef.current?.getItem(placeholder))
          treeModelRef.current.remove(
            placeholder,
            pending.kind === "directory" ? { recursive: true } : undefined,
          );
      });
    }
    const exists = /^"(.*)" already exists\.$/.exec(error);
    const existingName = exists ? (exists[1]!.split("/").at(-1) ?? exists[1]!) : null;
    showEntryError(
      pending ? gt`Couldn't create` : gt`Couldn't rename`,
      existingName !== null
        ? gt`'${{ name: existingName }}' already exists.`
        : error.includes("/")
          ? gt`A name can't be . or .. or contain / or \\.`
          : gt`Enter a name.`,
    );
  });

  const deleteEntry = async (relativePath: string, kind: "file" | "directory") => {
    const api = readLocalApi();
    if (!entryWorkspace || !api) return;
    if (actionRunning()) {
      showActionRunning();
      return;
    }
    const outcome = await deleteFileEntry(
      entryWorkspace,
      relativePath,
      { kind, confirm: (message) => api.dialogs.confirm(message, { variant: "destructive" }) },
      messages,
    );
    if (outcome._tag === "failed") {
      const name = relativePath.slice(relativePath.lastIndexOf("/") + 1);
      showEntryError(gt`Couldn't delete ${{ name }}`, outcome.message);
    }
    if (outcome._tag !== "cancelled") void load(parentFolder(relativePath), true);
  };

  const entryMenuItems = (isDirectory: boolean): ContextMenuItem<EntryAction>[] => {
    if (!entryWorkspace) return [];
    const disabled = actionRunning();
    return [
      ...(isDirectory
        ? [
            { id: "new-file" as const, label: gt`New file`, icon: "file-plus", disabled },
            { id: "new-folder" as const, label: gt`New folder`, icon: "folder-plus", disabled },
          ]
        : []),
      {
        id: "rename",
        label: gt`Rename`,
        icon: "pencil",
        separatorBefore: isDirectory,
        disabled,
      },
      { id: "delete", label: gt`Delete…`, icon: "trash", destructive: true, disabled },
    ];
  };

  const startRename = useStableCallback(async (path: string, isDirectory: boolean) => {
    if (actionRunning()) {
      showActionRunning();
      return;
    }
    const problem = await readRowIntoTree(path);
    if (problem !== null) {
      showEntryError(
        gt`Couldn't rename ${{ name: path.slice(path.lastIndexOf("/") + 1) }}`,
        problem,
      );
      return;
    }
    const model = treeModelRef.current;
    if (model) startRenamingRow(model, treeEntryPath(path, isDirectory));
  });

  const runEntryAction = (action: EntryAction, path: string, isDirectory: boolean) => {
    if (action === "new-file" || action === "new-folder")
      void startCreate(path, action === "new-file" ? "file" : "directory");
    else if (action === "rename") void startRename(path, isDirectory);
    else void deleteEntry(path, isDirectory ? "directory" : "file");
  };

  const showRootContextMenu = useStableCallback((position: { x: number; y: number }) => {
    const api = readLocalApi();
    if (!api || !entryWorkspace) return;
    const disabled = actionRunning();
    void api.contextMenu
      .show(
        [
          { id: "new-file" as const, label: gt`New file`, icon: "file-plus", disabled },
          { id: "new-folder" as const, label: gt`New folder`, icon: "folder-plus", disabled },
        ],
        position,
      )
      .then((clicked) => {
        if (clicked) runEntryAction(clicked, "", true);
      });
  });

  // Atelier fork: the space below the rows stands for the workspace root.
  const showBlankAreaContextMenu = (event: ReactMouseEvent) => {
    if (!entryWorkspace) return;
    const onRow = event.nativeEvent
      .composedPath()
      .some((target) => target instanceof HTMLElement && target.dataset.type === "item");
    if (onRow) return;
    event.preventDefault();
    showRootContextMenu({ x: event.clientX, y: event.clientY });
  };

  const showEntryContextMenu = useStableCallback(
    (item: TreeContextMenuItem, context: TreeContextMenuOpenContext) => {
      const api = readLocalApi();
      if (!api) {
        context.close();
        return;
      }
      const relativePath = item.path.replace(/\/$/, "");
      const mention = serializeComposerFileLink(panelPath(relativePath));
      const pointer = contextMenuPointerRef.current;
      const pointerIsFresh = pointer !== null && performance.now() - pointer.at < 1000;
      const anchorRect = context.anchorElement.getBoundingClientRect();
      const position = pointerIsFresh
        ? { x: pointer.x, y: pointer.y }
        : { x: anchorRect.left, y: anchorRect.bottom };
      const fileTarget = {
        environmentId,
        filePath: relativePath,
        workspaceRoot: cwd,
        isDirectory: item.kind === "directory",
      };
      const fileMenuItems = fileContextMenu.buildItems(fileTarget);
      const canOpenPreview =
        onOpenFilePreview !== undefined &&
        entryKindsRef.current.get(relativePath) === "file" &&
        isMarkdownPreviewFile(relativePath);
      const isDirectory = item.path.endsWith("/");
      const entryItems = entryMenuItems(isDirectory);
      const hostItems = [
        ...(canOpenPreview ? [{ id: "open-preview", label: gt`Open preview` }] : []),
        ...fileMenuItems,
        ...(downloadFile && item.kind !== "directory"
          ? [{ id: "download", label: gt({ context: "verb, saves a file" })`Download` }]
          : []),
        { id: "copy-path", label: gt`Copy path` },
        { id: "copy-mention", label: gt`Copy mention` },
        { id: "add-to-chat", label: gt`Add to chat` },
      ];
      // The app menu owns focus; the tree's outside-click handler would dismiss it before click.
      context.close({ restoreFocus: !pointerIsFresh });
      void settlePromise(async () => {
        const clicked = await api.contextMenu.show(
          [
            // Atelier fork: the entry actions come first, set off from the rest of the menu.
            ...entryItems,
            ...hostItems.map((entry, index) =>
              index === 0 && entryItems.length > 0 ? { ...entry, separatorBefore: true } : entry,
            ),
          ],
          position,
          pointerIsFresh ? pointer.source : undefined,
        );
        if (clicked === null) return;
        const entryAction = entryItems.find((entry) => entry.id === clicked);
        if (entryAction) {
          runEntryAction(entryAction.id, relativePath, isDirectory);
          return;
        }
        // Open-with submenu ids are absent from the top-level item list.
        const isFileMenuAction =
          fileMenuItems.some((entry) => entry.id === clicked) || clicked.startsWith("editor:");
        if (isFileMenuAction) {
          await fileContextMenu.activate(clicked as FileContextMenuAction, fileTarget);
          return;
        }
        if (clicked === "open-preview") {
          onOpenFilePreview?.(panelPath(relativePath));
          return;
        }
        if (clicked === "download") {
          downloadFile?.(cwd, relativePath);
          return;
        }
        if (clicked === "copy-path" || clicked === "copy-mention") {
          const copyingPath = clicked === "copy-path";
          try {
            await writeTextToClipboard(copyingPath ? joinHostPath(cwd, relativePath) : mention);
          } catch (error) {
            toastManager.add({
              type: "error",
              title: copyingPath ? gt`Failed to copy path` : gt`Failed to copy mention`,
              description: thrownErrorMessage(error, m) ?? gt`An error occurred.`,
            });
          }
          return;
        }
        if (clicked === "add-to-chat") {
          const composer = composerRef?.current;
          if (!composer) {
            toastManager.add({
              type: "error",
              title: gt`Unable to add to chat`,
              description: gt`Open a chat for this project and try again.`,
            });
            return;
          }
          const inserted = composer.insertTextAtEnd(`${mention} `, { ensureLeadingBoundary: true });
          if (!inserted) {
            toastManager.add({
              type: "error",
              title: gt`Unable to add to chat`,
              description: gt`The chat isn't ready to accept input right now.`,
            });
          }
        }
      }).then((result) => {
        if (!AsyncResult.isSuccess(result)) throw Cause.squash(result.cause);
      });
    },
  );

  const loadingDirectoriesRef = useRef(loadingDirectories);
  const revalidateDirectory = useStableCallback(revalidate);
  const dragMention = createFileTreeDragMentionController(
    hostFolder ? { mentionPath: (path: string) => joinHostPath(cwd, path) } : {},
  );
  const { model } = useFileTree({
    composition: {
      contextMenu: {
        triggerMode: "right-click",
        onOpen: (item, context) => {
          showEntryContextMenu(item, context);
        },
      },
    },
    dragAndDrop: { canDrop: () => false },
    density: "compact",
    fileTreeSearchMode: "hide-non-matches",
    flattenEmptyDirectories: true,
    initialExpansion: "closed",
    icons: T3_PIERRE_ICONS,
    onSelectionChange: (selectedPaths) => {
      // Update drag selection even for reveals so subsequent drags cannot use stale paths.
      dragMention.handleSelectionChange(selectedPaths);
      if (syncingSelectionRef.current) return;
      if (dragMention.isDragInProgress()) {
        return;
      }
      const selectedPath = selectedPaths.at(-1)?.replace(/\/$/, "");
      if (selectedPath && entryKindsRef.current.get(selectedPath) === "file") {
        treeSelectionPathRef.current = selectedPath;
        onOpenFile(panelPath(selectedPath), "preview");
      }
    },
    paths: [],
    renaming: {
      canRename: () => canRenameEntries(),
      onRename: (event) => handleTreeRename(event),
      onError: (error) => handleTreeRenameError(error),
    },
    renderRowDecoration: ({ item, row }) => {
      const path = item.path.replace(/\/$/, "");
      const open = row.kind === "directory" && row.isExpanded;
      // Pierre calls this for the rows it renders, which is the only sign of what is on screen.
      revalidateDirectory(open ? path : path.slice(0, Math.max(0, path.lastIndexOf("/"))));
      return open && loadingDirectoriesRef.current.has(path)
        ? { icon: "t3-tree-icon-loading", title: gt`Loading…` }
        : null;
    },
    search: false,
    // Pierre reports a trimmed, lowercased query; only its close (Escape in the tree) changes the field.
    onSearchChange: (value) => {
      if (value === null && !rebuildingTreeRef.current) setQuery("");
    },
    unsafeCSS: PIERRE_TREE_UNSAFE_CSS,
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- makes the Pierre tree model re-render row decorations when loading directories change
  useEffect(() => {
    if (loadingDirectoriesRef.current === loadingDirectories) return;
    loadingDirectoriesRef.current = loadingDirectories;
    model.setComposition(model.getComposition());
  }, [loadingDirectories, model]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- hands the Pierre tree model to the entry handlers its own options call, which exist before it
  useInsertionEffect(() => {
    treeModelRef.current = model;
  }, [model]);
  const search = useFileTreeSearch(model);
  // Pierre restores the unfiltered tree when a search has no matches.
  const hasNoSearchMatches = search.value.trim().length > 0 && search.matchingPaths.length === 0;
  const allDirectoriesExpanded = useFileTreeSelector(model, (currentModel) =>
    areAllDirectoriesExpanded(currentModel, expandableDirectoryPaths),
  );
  const collapsesAll = expandAll || allDirectoriesExpanded;
  const toggleAllDirectories = () => {
    const expanded = !collapsesAll;
    setExpandAll(expanded);
    setAllDirectoriesExpanded(
      model,
      expanded ? expandableDirectoryPaths : directoryPaths,
      expanded,
    );
  };
  const closeSearch = () => {
    setQuery("");
    search.close();
  };
  const searchInputRef = useRef<HTMLInputElement>(null);
  const focusSearch = () => {
    searchInputRef.current?.focus();
    searchInputRef.current?.select();
  };
  const view = useOwnerWindow();
  const onPanelAction = useEffectEvent((action: PreviewAction) => {
    // Hidden panel tabs stay mounted; only the visible Files tab answers.
    if (action === "find" && searchInputRef.current?.getClientRects().length) focusSearch();
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to the panel find command, which fires while focus is anywhere in the right panel
  useEffect(() => {
    if (!answersPanelFind) return;
    return subscribePreviewAction(onPanelAction, view);
  }, [answersPanelFind, view]);
  const expandedPathsRef = useRef(new Set<string>());
  const expansionRoot = `${environmentId}:${cwd}`;
  // Folders expanded when the panel last unmounted; each reopens once lazy loading lists it.
  const [pendingExpandedPaths] = useState(() => new Set(readExpandedDirectories(expansionRoot)));
  // Folders just opened and not listed yet, with how many only-child folders may open below each.
  // Pierre merges such a chain into one row that takes its open state from the last folder.
  const openingPathsRef = useRef(new Map<string, number>());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- subscribes to the Pierre tree model to load directories as they are expanded
  useEffect(() => {
    const currentPaths = new Set(directoryPaths);
    for (const path of expandedPathsRef.current) {
      if (currentPaths.has(path)) continue;
      expandedPathsRef.current.delete(path);
      // Atelier fork: a search over changed files hides browsed folders; they reopen after it.
      if (hidingBrowsedFolders) pendingExpandedPaths.add(path);
    }
    for (const path of openingPathsRef.current.keys()) {
      if (!currentPaths.has(path)) openingPathsRef.current.delete(path);
    }
    let childrenByParent: ReadonlyMap<string, ProjectEntry | null> | null = null;
    const openOnlyChild = (path: string) => {
      const remaining = openingPathsRef.current.get(path);
      if (remaining === undefined) return;
      if (childrenByParent === null) childrenByParent = onlyChildren(directoryEntries);
      const child = childrenByParent.get(path.replace(/\/$/, ""));
      if (child === undefined) return;
      // Like expand all, leave an ignored folder such as `node_modules` to open by hand.
      const opensChild =
        child?.kind === "directory" &&
        (!child.ignored ||
          directoryEntries.some((entry) => entry.ignored && treePath(entry) === path));
      if (!opensChild || remaining === 0) {
        openingPathsRef.current.delete(path);
        return;
      }
      const childItem = model.getItem(treePath(child));
      // The listing reaches the tree after this effect, which notifies again.
      if (!childItem || !("expand" in childItem)) return;
      openingPathsRef.current.delete(path);
      if (childItem.isExpanded()) return;
      openingPathsRef.current.set(treePath(child), remaining - 1);
      childItem.expand();
    };
    const ancestorsExpanded = (path: string) => {
      const segments = path.split("/").filter(Boolean);
      return segments.slice(0, -1).every((_, index) => {
        const ancestor = model.getItem(`${segments.slice(0, index + 1).join("/")}/`);
        return (
          ancestor?.isDirectory() === true && "isExpanded" in ancestor && ancestor.isExpanded()
        );
      });
    };
    // Restoring calls item.expand(), which notifies subscribers synchronously.
    const loadExpanded = coalesceReentrantCalls(() => {
      if (model.isSearchOpen()) return;
      let changed = false;
      for (const path of directoryPaths) {
        const item = model.getItem(path);
        // A folder keeps its expanded flag under a collapsed parent; expanding it opens the parent.
        let restored = false;
        if (
          item?.isDirectory() &&
          pendingExpandedPaths.has(path) &&
          ancestorsExpanded(path) &&
          "expand" in item
        ) {
          pendingExpandedPaths.delete(path);
          item.expand();
          restored = true;
        }
        if (item?.isDirectory() && "isExpanded" in item && item.isExpanded()) {
          if (!expandedPathsRef.current.has(path)) {
            expandedPathsRef.current.add(path);
            changed = true;
            if (!restored && !openingPathsRef.current.has(path)) {
              openingPathsRef.current.set(path, MAX_FOLDERS_OPENED_WITH_PARENT);
            }
            void load(path.replace(/\/$/, ""));
          }
          openOnlyChild(path);
        } else {
          if (item?.isDirectory() && expandedPathsRef.current.has(path)) setExpandAll(false);
          openingPathsRef.current.delete(path);
          if (expandedPathsRef.current.delete(path)) changed = true;
        }
      }
      if (changed) {
        writeExpandedDirectories(expansionRoot, [
          ...expandedPathsRef.current,
          ...pendingExpandedPaths,
        ]);
      }
    });
    loadExpanded();
    return model.subscribe(loadExpanded);
  }, [
    directoryEntries,
    directoryPaths,
    expansionRoot,
    hidingBrowsedFolders,
    load,
    model,
    pendingExpandedPaths,
  ]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- pushes ignored-file status into the imperative Pierre tree model
  useEffect(() => {
    model.setGitStatus(
      entries
        .filter((entry) => entry.ignored)
        .map((entry) => ({
          path: treePath(entry),
          status: "ignored",
        })),
    );
  }, [entries, model]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- loads the selected file's ancestor directories and aborts on cleanup
  useEffect(() => {
    if (!selectedPath) return;
    const controller = new AbortController();
    void loadFileAncestors(selectedPath, load, { signal: controller.signal });
    return () => {
      controller.abort();
    };
  }, [load, selectedPath]);
  const stopFollowingReveal = () => {
    followedRevealRef.current = null;
  };
  const handleSearchValueChange = (value: string) => {
    if (value.trim().length === 0) search.close();
    else search.setValue(value);
    setQuery(value);
  };
  const refreshDirectories = () => {
    refresh();
    // Renders the rows again, so each one on screen revalidates the folders it comes from.
    model.setComposition(model.getComposition());
  };
  const handleRefresh = () => {
    refreshDirectories();
    if (query.trim()) pathSearch.refresh();
    onRefreshSelectedFile?.();
  };
  useWorkspaceMutationRefresh({
    mutationId: workspaceMutationId,
    refresh: () => {
      refreshDirectories();
      if (query.trim()) pathSearch.refresh();
    },
    resourceKey: `files:${environmentId}:${cwd}`,
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- applies tree path changes to the imperative Pierre tree model as a reset or batch update
  useEffect(() => {
    for (const resolve of treeSyncWaitersRef.current.splice(0)) resolve();
    if (!ready) return;
    if (previousTreePathsRef.current === treePaths) return;
    entryKindsRef.current = entryKinds;
    const previousTreePaths = previousTreePathsRef.current;
    previousTreePathsRef.current = treePaths;
    if (previousTreePaths === null) {
      model.resetPaths(treePaths);
      return;
    }
    const updates = buildFileTreePathUpdates(previousTreePaths, treePaths);
    if (shouldRebuildFileTree(previousTreePaths, treePaths, updates)) {
      // A reset keeps old search matches, so search closes first and recomputes afterwards.
      const activeSearch = model.isSearchOpen() ? model.getSearchValue() : null;
      rebuildingTreeRef.current = true;
      if (activeSearch !== null) model.closeSearch();
      model.resetPaths(treePaths, { initialExpandedPaths: [...expandedPathsRef.current] });
      if (activeSearch !== null) model.setSearch(activeSearch);
      rebuildingTreeRef.current = false;
    } else if (updates.length > 0) {
      model.batch(updates);
    } else {
      return;
    }
    if (followedRevealRef.current !== null) {
      model.scrollToPath(followedRevealRef.current, { focus: false, offset: "center" });
    }
  }, [ready, entryKinds, model, treePaths]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- expands every directory in the Pierre tree model while expand-all is on and no search is active
  useEffect(() => {
    // Atelier fork: a tree found to hold a VCS plugin's checkout stops expanding at once.
    if (expandAll && !treeWalkUnavailable && !query.trim())
      setAllDirectoriesExpanded(model, expandableDirectoryPaths, true);
  }, [expandableDirectoryPaths, expandAll, model, query, treeWalkUnavailable]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reveals an externally selected path in the Pierre tree model by expanding, selecting and scrolling
  useEffect(() => {
    if (!selectedPath) {
      handledRevealRef.current = null;
      followedRevealRef.current = null;
      return;
    }
    const selectedKind = entryKinds.get(selectedPath);
    if (selectedKind === undefined) {
      handledRevealRef.current = null;
      return;
    }
    const revealRequest = { path: selectedPath, revealId: selectedPathRevealId };
    const handledReveal = handledRevealRef.current;
    // Refresh rebuilds treePaths; replaying handled reveals would close search and steal focus.
    if (
      handledReveal?.path === revealRequest.path &&
      handledReveal.revealId === revealRequest.revealId
    ) {
      return;
    }
    const selectedTreePath = selectedKind === "directory" ? `${selectedPath}/` : selectedPath;
    const selectedItem = model.getItem(selectedTreePath);
    if (!selectedItem) return;

    // Reveal only external selections; tree selections are visible and re-revealing would close search.
    const selectedInTree = model
      .getSelectedPaths()
      .some((path) => path.replace(/\/$/, "") === selectedPath);
    if (selectedInTree && treeSelectionPathRef.current === selectedPath) {
      treeSelectionPathRef.current = null;
      handledRevealRef.current = revealRequest;
      followedRevealRef.current = null;
      return;
    }
    treeSelectionPathRef.current = null;
    handledRevealRef.current = revealRequest;

    syncingSelectionRef.current = true;
    setQuery("");
    model.closeSearch();
    for (const path of model.getSelectedPaths()) {
      model.getItem(path)?.deselect();
    }

    // Directory paths include trailing slashes; ancestor lookups must match.
    const segments = selectedPath.split("/");
    let ancestorPath = "";
    for (const segment of segments.slice(0, -1)) {
      ancestorPath = ancestorPath ? `${ancestorPath}/${segment}` : segment;
      const item = model.getItem(`${ancestorPath}/`) ?? model.getItem(ancestorPath);
      if (item && "expand" in item) item.expand();
    }

    if ("expand" in selectedItem) selectedItem.expand();
    selectedItem.select();
    model.scrollToPath(selectedTreePath, {
      focus: true,
      offset: "center",
    });
    followedRevealRef.current = selectedTreePath;
    queueMicrotask(() => {
      syncingSelectionRef.current = false;
    });
  }, [entryKinds, model, selectedPath, selectedPathRevealId]);

  return (
    <div
      className="flex min-h-0 flex-1 flex-col bg-background"
      data-file-browser-panel={`${environmentId}:${cwd}`}
      data-panel-find-responder={answersPanelFind ? "" : undefined}
      // Capture runs before the tree's shadow-internal row handler opens the menu.
      onContextMenuCapture={(event) => {
        contextMenuPointerRef.current = {
          x: event.clientX,
          y: event.clientY,
          at: event.timeStamp,
          source: contextMenuSourceOf(event),
        };
      }}
      // Capture dragstart before the tree selects the row so selection sees the drag flag.
      onDragStartCapture={(event) => dragMention.handleDragStart(event.nativeEvent)}
      onDragEnd={() => dragMention.handleDragEnd((path) => model.getItem(path)?.deselect())}
      onWheel={stopFollowingReveal}
      onPointerDown={stopFollowingReveal}
      onTouchStart={stopFollowingReveal}
      // Atelier fork: F2 renames the focused row inside the tree, without opening it.
      onKeyDownCapture={(event) => {
        if (event.key !== "F2" || !entryWorkspace) return;
        const path = event.nativeEvent.composedPath();
        // F2 in the name field keeps the name being typed.
        if (path.some((target) => target instanceof HTMLInputElement)) return;
        const onRow = path.some(
          (target) => target instanceof HTMLElement && target.dataset.type === "item",
        );
        const focused = model.getFocusedPath();
        if (!onRow || focused === null) return;
        event.preventDefault();
        event.stopPropagation();
        void startRename(focused.replace(/\/$/, ""), focused.endsWith("/"));
      }}
      onKeyDown={(event) => {
        stopFollowingReveal();
        const isModPressed = isMacPlatform(navigator.platform) ? event.metaKey : event.ctrlKey;
        if (!isModPressed || event.altKey || event.shiftKey || event.key.toLowerCase() !== "f")
          return;
        event.preventDefault();
        focusSearch();
      }}
    >
      <div
        className="flex h-10 min-h-10 shrink-0 items-center gap-1 border-b border-border/60 bg-background px-2 in-data-[preview-panel-mode=inline]:mb-1 in-data-[preview-panel-mode=inline]:h-9 in-data-[preview-panel-mode=inline]:min-h-9 in-data-[preview-panel-mode=inline]:border-b-transparent"
        data-surface-subheader
      >
        <RefreshFilesButton isPending={isPending} onRefresh={handleRefresh} />
        {entryWorkspace ? (
          <>
            <NewEntryButton
              label={gt`New file`}
              icon={<FilePlusIcon className="size-3.5" />}
              onClick={() => void startCreate("", "file")}
            />
            <NewEntryButton
              label={gt`New folder`}
              icon={<FolderPlusIcon className="size-3.5" />}
              onClick={() => void startCreate("", "directory")}
            />
          </>
        ) : null}
        <FileSearchField
          ref={searchInputRef}
          name="project-files-search"
          ariaLabel={gt`Search ${{ projectName }} files`}
          value={query}
          onValueChange={handleSearchValueChange}
          onClose={closeSearch}
        />
        {directoryPaths.length > 0 && !hostFolder && !treeWalkUnavailable ? (
          <SharedTooltipTrigger
            render={
              <Button
                type="button"
                size="icon-xs"
                variant="ghost"
                aria-label={collapsesAll ? gt`Collapse all folders` : gt`Expand all folders`}
                onClick={toggleAllDirectories}
              />
            }
            label={collapsesAll ? gt`Collapse all folders` : gt`Expand all folders`}
          >
            {collapsesAll ? (
              <ChevronsDownUpIcon className="size-3.5" />
            ) : (
              <ChevronsUpDownIcon className="size-3.5" />
            )}
          </SharedTooltipTrigger>
        ) : null}
      </div>
      {error || pathSearch.error ? (
        <button
          type="button"
          onClick={handleRefresh}
          className="p-4 text-left text-xs leading-relaxed text-destructive"
        >
          {gt`${{ error: error ?? pathSearch.error }} Click to retry.`}
        </button>
      ) : null}
      {query.trim() && pathSearch.truncated && !pathSearch.isPending ? (
        <div className="px-3 py-1 text-xs text-muted-foreground">
          <T>More matches available. Refine your search.</T>
        </div>
      ) : null}
      {query.trim() && pathSearch.localChangesOnly && !hasNoSearchMatches ? (
        <div className="px-3 py-1 text-xs text-muted-foreground">
          <T>Only changed files are searched here.</T>
        </div>
      ) : null}
      {(!ready || pathSearch.isPending) && (
        <div
          role="status"
          className={
            entries.length > 0 && !hasNoSearchMatches
              ? "sr-only"
              : "px-3 py-1 text-xs text-muted-foreground"
          }
        >
          <T>Loading files…</T>
        </div>
      )}
      {hasNoSearchMatches ? (
        ready && !isPending && !pathSearch.isPending && !error && !pathSearch.error ? (
          <div
            role="status"
            // Fills the panel, so the whole blank area below the message opens the root menu.
            className="min-h-0 flex-1 px-3 py-4 text-xs text-muted-foreground"
            onContextMenu={showBlankAreaContextMenu}
          >
            {pathSearch.unavailable ? (
              <T>File search isn't available in this folder. Open folders to browse it.</T>
            ) : pathSearch.localChangesOnly ? (
              <T>No matching changed files. Only changed files are searched here.</T>
            ) : (
              <T>No matching files.</T>
            )}
          </div>
        ) : null
      ) : (
        <FileTree
          model={model}
          aria-label={gt`${{ projectName }} files`}
          className="min-h-0 flex-1 overflow-hidden"
          onClickCapture={(event) => {
            if (
              event.defaultPrevented ||
              event.button !== 0 ||
              event.ctrlKey ||
              event.metaKey ||
              event.shiftKey ||
              event.altKey ||
              dragMention.isDragInProgress()
            ) {
              return;
            }
            // Pierre emits no change for its sole selected row; read before the click to avoid double opens.
            const selected = model.getSelectedPaths();
            const path = selected.length === 1 ? selected[0] : undefined;
            if (!path || entryKindsRef.current.get(path) !== "file") return;
            const clickedSelectedRow = event.nativeEvent
              .composedPath()
              .some(
                (node) =>
                  node instanceof HTMLElement && node.getAttribute("data-item-path") === path,
              );
            if (!clickedSelectedRow) return;
            treeSelectionPathRef.current = path;
            onOpenFile(panelPath(path), event.detail >= 2 ? "kept" : "preview");
          }}
          style={pierreTreeStyle(resolvedTheme)}
          onPointerOver={titleClippedPierreTreeRow}
          onContextMenu={showBlankAreaContextMenu}
        />
      )}
    </div>
  );
}

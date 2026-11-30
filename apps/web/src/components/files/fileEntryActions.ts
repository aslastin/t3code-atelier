// Atelier fork: create, rename and delete workspace entries from the Files panel, keeping open
// editors, their unsaved edits and pending saves on the right path.
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { executeAtomQuery, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  type EnvironmentId,
  ProjectEntryError,
  type ProjectRenameEntryResult,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-react";

import type { MessageResolver } from "~/i18n/messages";
import { selectThreadRightPanelState, useRightPanelStore } from "~/rightPanelStore";
import { environmentCatalog } from "~/connection/catalog";
import { appAtomRegistry, subscribeAtomChanges } from "~/rpc/atomRegistry";
import { projectEnvironment } from "~/state/projects";

import {
  discardFileSaves,
  type FileSaveTarget,
  holdFileSaves,
  openFileSaveTargets,
} from "./fileSaveSessions";
import { recordFileEntryMove } from "./fileEntryMoves";
import {
  clearProjectFileQueryData,
  confirmProjectFileQueryData,
  getUnsavedProjectFileQueryData,
  listUnsavedProjectFiles,
  setProjectFileQueryData,
} from "./projectFilesQueryState";

export interface FileEntryWorkspace {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  /** The panel whose file tabs follow a rename or close on delete. */
  readonly threadRef: ScopedThreadRef;
}

export type FileEntryOutcome<A> =
  | { readonly _tag: "done"; readonly value: A }
  | { readonly _tag: "cancelled" }
  | { readonly _tag: "failed"; readonly message: string };

const isAtOrBelow = (path: string, folder: string) =>
  path === folder || path.startsWith(`${folder}/`);

export const parentFolder = (path: string) => path.slice(0, Math.max(0, path.lastIndexOf("/")));

const savesAtOrBelow =
  ({ environmentId, cwd }: FileEntryWorkspace, folder: string) =>
  (target: FileSaveTarget) =>
    target.environmentId === environmentId &&
    target.cwd === cwd &&
    isAtOrBelow(target.relativePath, folder);

// One action at a time per workspace: the tree shows a rename or a new entry before the server
// answers, so an action started meanwhile could act on a name that never comes to be.
const running = new Map<string, number>();
const workspaceKey = ({ environmentId, cwd }: FileEntryWorkspace) =>
  JSON.stringify([environmentId, cwd]);

/** Whether a create, rename or delete is still running in the workspace. */
export function fileEntryActionRunning(workspace: FileEntryWorkspace): boolean {
  return running.has(workspaceKey(workspace));
}

async function oneAtATime<A>(workspace: FileEntryWorkspace, action: () => Promise<A>): Promise<A> {
  const key = workspaceKey(workspace);
  running.set(key, (running.get(key) ?? 0) + 1);
  try {
    return await action();
  } finally {
    const left = running.get(key)! - 1;
    if (left === 0) running.delete(key);
    else running.set(key, left);
  }
}

// A path that vanished in a failed action keeps its drafts on screen, but nothing may write them
// back until the path is created again.
const retiredHolds = new Map<
  string,
  { readonly workspace: FileEntryWorkspace; readonly path: string; readonly release: () => void }
>();
const retiredKey = ({ environmentId, cwd }: FileEntryWorkspace, path: string) =>
  JSON.stringify([environmentId, cwd, path]);

function releaseRetired(workspace: FileEntryWorkspace, path: string): void {
  for (const [key, retired] of retiredHolds) {
    if (
      retired.workspace.environmentId !== workspace.environmentId ||
      retired.workspace.cwd !== workspace.cwd ||
      retired.path !== path
    )
      continue;
    retiredHolds.delete(key);
    retired.release();
  }
}

const isProjectEntryError = Schema.is(ProjectEntryError);

function fileEntryErrorMessage(cause: unknown, resolve: MessageResolver): string {
  if (isProjectEntryError(cause)) {
    const name = cause.relativePath.split("/").at(-1) ?? cause.relativePath;
    switch (cause.failure) {
      case "invalid_name":
        return resolve(msg("''{name}'' is not a valid name.", { name }));
      case "entry_exists":
        return resolve(msg("''{name}'' already exists.", { name }));
      case "entry_missing":
        return resolve(msg("''{name}'' no longer exists.", { name }));
      case "not_empty":
        return resolve(msg("The folder ''{name}'' is not empty.", { name }));
      case "outside_root":
        return resolve(msg("''{name}'' cannot be changed from the Files panel.", { name }));
      case "vcs_failed":
        return (
          cause.detail ?? resolve(msg("Version control could not rename ''{name}''.", { name }))
        );
      case "operation_failed":
        return cause.detail ?? resolve(msg("''{name}'' could not be changed.", { name }));
    }
  }
  return thrownErrorMessage(cause, resolve) ?? resolve(msg("An error occurred."));
}

/** Whether the listing of the file's folder still holds it; null while the root can't be read. */
async function fileStillExists(
  workspace: FileEntryWorkspace,
  path: string,
): Promise<boolean | null> {
  const folder = parentFolder(path);
  const listing = await executeAtomQuery(
    appAtomRegistry,
    projectEnvironment.listEntries({
      environmentId: workspace.environmentId,
      input: { cwd: workspace.cwd, directoryPath: folder },
    }),
    { refresh: true, reportFailure: false, reportDefect: false },
  );
  if (AsyncResult.isSuccess(listing))
    return listing.value.entries.some((entry) => entry.path === path);
  // A folder that cannot be read is no sign the file is gone, unless the folder itself is.
  return folder === "" ? null : await fileStillExists(workspace, folder);
}

const sessionGeneration = (workspace: FileEntryWorkspace) =>
  appAtomRegistry.get(environmentCatalog.sessionGenerationAtom(workspace.environmentId));

/**
 * Releases a held file found still in place once its environment connects again, at once if it
 * has since `generation`, the session its check ran in.
 */
function recheckOnReconnect(workspace: FileEntryWorkspace, path: string, generation: number): void {
  const recheck = () => {
    if (!retiredHolds.has(retiredKey(workspace, path))) return;
    const checkedIn = sessionGeneration(workspace);
    void fileStillExists(workspace, path).then((exists) => {
      if (exists === true) releaseRetired(workspace, path);
      else if (exists === null) recheckOnReconnect(workspace, path, checkedIn);
    });
  };
  if (sessionGeneration(workspace) !== generation) return recheck();
  const stop = subscribeAtomChanges(
    environmentCatalog.sessionGenerationAtom(workspace.environmentId),
    () => {
      stop();
      recheck();
    },
  );
}

/**
 * After a failed action, which may have moved some entries: each unsaved file at or below the path
 * saves again only if it is still where it was, or stays held, edits kept, until a new file is
 * created there.
 */
async function settleFailure(
  workspace: FileEntryWorkspace,
  path: string,
  release: () => void,
): Promise<void> {
  const { environmentId, cwd } = workspace;
  forgetFileReads(workspace);
  // Files with unsaved edits, and files open in an editor or a tab that could write them again.
  const tabs = selectThreadRightPanelState(
    useRightPanelStore.getState().byThreadKey,
    workspace.threadRef,
  ).surfaces.flatMap((surface) =>
    surface.kind === "file" &&
    surface.attachment === undefined &&
    isAtOrBelow(surface.relativePath, path)
      ? [surface.relativePath]
      : [],
  );
  const drafts = [
    ...new Set([
      ...listUnsavedProjectFiles(environmentId, cwd, (draft) => isAtOrBelow(draft, path)),
      ...openFileSaveTargets(savesAtOrBelow(workspace, path)).map((target) => target.relativePath),
      ...tabs,
    ]),
  ];
  const gone: string[] = [];
  // Unknown, as while disconnected, counts as gone until a read after reconnecting finds it.
  const unknown = new Set<string>();
  const generation = sessionGeneration(workspace);
  for (const draft of drafts) {
    const exists = await fileStillExists(workspace, draft);
    if (exists === true) continue;
    gone.push(draft);
    if (exists === null) unknown.add(draft);
  }
  // Each gone file's own hold starts before the action's hold ends, so no save slips between.
  const retired = gone.map((draft) => {
    const holding = holdFileSaves(
      (target) =>
        target.environmentId === environmentId &&
        target.cwd === cwd &&
        target.relativePath === draft,
    );
    return { draft, holding };
  });
  release();
  for (const { draft, holding } of retired) {
    const key = retiredKey(workspace, draft);
    retiredHolds.get(key)?.release();
    retiredHolds.set(key, { workspace, path: draft, release: await holding });
    if (unknown.has(draft)) recheckOnReconnect(workspace, draft, generation);
  }
}

/** Cached reads and searches of created, moved or deleted paths, or of ones below, are stale. */
function forgetFileReads(workspace: FileEntryWorkspace): void {
  appAtomRegistry.update(
    projectEnvironment.fileEntriesRevision(workspace.environmentId, workspace.cwd),
    (revision) => revision + 1,
  );
}

function failed<A>(cause: Cause.Cause<unknown>, resolve: MessageResolver): FileEntryOutcome<A> {
  return { _tag: "failed", message: fileEntryErrorMessage(Cause.squash(cause), resolve) };
}

export async function createFileEntry(
  workspace: FileEntryWorkspace,
  input: {
    readonly parentPath: string;
    readonly name: string;
    readonly kind: "file" | "directory";
  },
  resolve: MessageResolver,
): Promise<FileEntryOutcome<string>> {
  return oneAtATime(workspace, () => runCreate(workspace, input, resolve));
}

async function runCreate(
  workspace: FileEntryWorkspace,
  input: {
    readonly parentPath: string;
    readonly name: string;
    readonly kind: "file" | "directory";
  },
  resolve: MessageResolver,
): Promise<FileEntryOutcome<string>> {
  const result = await runAtomCommand(
    appAtomRegistry,
    projectEnvironment.createEntry,
    { environmentId: workspace.environmentId, input: { cwd: workspace.cwd, ...input } },
    { reportFailure: false },
  );
  if (!AsyncResult.isSuccess(result)) {
    forgetFileReads(workspace);
    return failed(result.cause, resolve);
  }
  // A held draft may write into a new, empty file; a renamed-in file or a folder keeps its own.
  if (input.kind === "file") releaseRetired(workspace, result.value.relativePath);
  forgetFileReads(workspace);
  return { _tag: "done", value: result.value.relativePath };
}

export async function renameFileEntry(
  workspace: FileEntryWorkspace,
  relativePath: string,
  newName: string,
  resolve: MessageResolver,
): Promise<
  FileEntryOutcome<ProjectRenameEntryResult & { readonly unsavedPaths: ReadonlyArray<string> }>
> {
  return oneAtATime(workspace, () => runRename(workspace, relativePath, newName, resolve));
}

async function runRename(
  workspace: FileEntryWorkspace,
  relativePath: string,
  newName: string,
  resolve: MessageResolver,
): Promise<
  FileEntryOutcome<ProjectRenameEntryResult & { readonly unsavedPaths: ReadonlyArray<string> }>
> {
  const { environmentId, cwd } = workspace;
  const parent = parentFolder(relativePath);
  const destination = parent === "" ? newName : `${parent}/${newName}`;
  const affected = savesAtOrBelow(workspace, relativePath);
  // Pending edits are written first, so they move with their files.
  const release = await holdFileSaves(affected, { flush: true });
  // Edits of a vanished file still held there would be lost under the file renamed onto them. Any
  // spelling counts, as a filesystem that ignores case takes it for the same name.
  const heldDraft = [...retiredHolds.values()].find(
    (retired) =>
      retired.workspace.environmentId === environmentId &&
      retired.workspace.cwd === cwd &&
      isAtOrBelow(retired.path.toLowerCase(), destination.toLowerCase()) &&
      getUnsavedProjectFileQueryData(environmentId, cwd, retired.path),
  );
  if (heldDraft) {
    release();
    return {
      _tag: "failed",
      message: resolve(
        msg(
          "Unsaved edits of the removed file ''{path}'' are still open. Create it again to keep them, or choose another name.",
          { path: heldDraft.path },
        ),
      ),
    };
  }
  const result = await runAtomCommand(
    appAtomRegistry,
    projectEnvironment.renameEntry,
    { environmentId, input: { cwd, relativePath, newName } },
    { reportFailure: false },
  );
  if (!AsyncResult.isSuccess(result)) {
    await settleFailure(workspace, relativePath, release);
    return failed(result.cause, resolve);
  }
  const to = result.value.relativePath;
  // Unsaved edits, typed while the rename ran, move with their files.
  const moved: Array<{ readonly path: string; readonly contents: string }> = [];
  for (const path of listUnsavedProjectFiles(environmentId, cwd, (path) =>
    isAtOrBelow(path, relativePath),
  )) {
    const unsaved = getUnsavedProjectFileQueryData(environmentId, cwd, path);
    clearProjectFileQueryData(environmentId, cwd, path);
    if (!unsaved) continue;
    const movedPath = `${to}${path.slice(relativePath.length)}`;
    setProjectFileQueryData(environmentId, cwd, movedPath, unsaved.contents);
    moved.push({ path: movedPath, contents: unsaved.contents });
  }
  discardFileSaves(affected);
  // A file held since it vanished has nothing of its own to write, so the file renamed onto its
  // path saves; one edited since the check above stays held. Below a renamed folder, only a file
  // that came with it is released.
  const releasable = (path: string) =>
    moved.some((file) => file.path === path) ||
    !getUnsavedProjectFileQueryData(environmentId, cwd, path);
  for (const retired of retiredHolds.values()) {
    if (
      retired.workspace.environmentId !== environmentId ||
      retired.workspace.cwd !== cwd ||
      !isAtOrBelow(retired.path, to) ||
      !releasable(retired.path)
    )
      continue;
    if (retired.path === to) releaseRetired(workspace, to);
    else
      void fileStillExists(workspace, retired.path).then((exists) => {
        if (exists === true && releasable(retired.path)) releaseRetired(workspace, retired.path);
      });
  }
  recordFileEntryMove(workspace.threadRef, environmentId, cwd, relativePath, to);
  release();
  // Written here rather than by an editor at the new path: a rendered preview, such as an
  // `.html` file's, has none. An editor's later, newer save queues behind this one.
  const failedWrites = await Promise.all(
    moved.map(async ({ path, contents }) => {
      const written = await runAtomCommand(
        appAtomRegistry,
        projectEnvironment.writeFile,
        { environmentId, input: { cwd, relativePath: path, contents } },
        { reportFailure: false },
      );
      if (!AsyncResult.isSuccess(written)) return [path];
      confirmProjectFileQueryData(environmentId, cwd, path, contents);
      return [];
    }),
  );
  forgetFileReads(workspace);
  return { _tag: "done", value: { ...result.value, unsavedPaths: failedWrites.flat() } };
}

export interface DeleteFileEntryOptions {
  readonly kind: "file" | "directory";
  /** Asks the user; false cancels. */
  readonly confirm: (message: string) => Promise<boolean>;
}

function deleteQuestion(
  relativePath: string,
  folder: { readonly nonEmpty: boolean } | null,
  unsavedCount: number,
  resolve: MessageResolver,
): string {
  const lines =
    folder === null
      ? [
          resolve(msg("Delete ''{path}''?", { path: relativePath })),
          resolve(msg("This can't be undone.")),
        ]
      : [
          resolve(msg("Delete the folder ''{path}''?", { path: relativePath })),
          folder.nonEmpty
            ? resolve(msg("Its contents will be permanently deleted."))
            : resolve(msg("This can't be undone.")),
        ];
  if (unsavedCount > 0)
    lines.push(
      resolve(
        msg(
          "{count, plural, one {Unsaved edits in # open file will be discarded.} other {Unsaved edits in # open files will be discarded.}}",
          { count: unsavedCount },
        ),
      ),
    );
  return lines.join("\n");
}

async function folderHasEntries(workspace: FileEntryWorkspace, path: string): Promise<boolean> {
  const listing = await executeAtomQuery(
    appAtomRegistry,
    projectEnvironment.listEntries({
      environmentId: workspace.environmentId,
      input: { cwd: workspace.cwd, directoryPath: path },
    }),
    { refresh: true, reportFailure: false, reportDefect: false },
  );
  return !AsyncResult.isSuccess(listing) || listing.value.entries.length > 0;
}

export async function deleteFileEntry(
  workspace: FileEntryWorkspace,
  relativePath: string,
  options: DeleteFileEntryOptions,
  resolve: MessageResolver,
): Promise<FileEntryOutcome<string>> {
  return oneAtATime(workspace, () => runDelete(workspace, relativePath, options, resolve));
}

async function runDelete(
  workspace: FileEntryWorkspace,
  relativePath: string,
  options: DeleteFileEntryOptions,
  resolve: MessageResolver,
): Promise<FileEntryOutcome<string>> {
  const { environmentId, cwd } = workspace;
  const unsaved = () =>
    listUnsavedProjectFiles(environmentId, cwd, (path) => isAtOrBelow(path, relativePath));
  let kind = options.kind;
  let nonEmpty = kind === "directory" && (await folderHasEntries(workspace, relativePath));
  for (;;) {
    const question = deleteQuestion(
      relativePath,
      kind === "directory" ? { nonEmpty } : null,
      unsaved().length,
      resolve,
    );
    if (!(await options.confirm(question))) return { _tag: "cancelled" };
    const affected = savesAtOrBelow(workspace, relativePath);
    const release = await holdFileSaves(affected);
    const result = await runAtomCommand(
      appAtomRegistry,
      projectEnvironment.deleteEntry,
      { environmentId, input: { cwd, relativePath, recursive: nonEmpty } },
      { reportFailure: false },
    );
    if (AsyncResult.isSuccess(result)) {
      for (const path of unsaved()) clearProjectFileQueryData(environmentId, cwd, path);
      discardFileSaves(affected);
      recordFileEntryMove(workspace.threadRef, environmentId, cwd, relativePath, null);
      release();
      forgetFileReads(workspace);
      return { _tag: "done", value: result.value.relativePath };
    }
    const cause = Cause.squash(result.cause);
    // Files the listing leaves out, such as a nested `.git`, still make the folder non-empty.
    if (!nonEmpty && isProjectEntryError(cause) && cause.failure === "not_empty") {
      release();
      // Only a folder can be not empty, whatever the row showed.
      kind = "directory";
      nonEmpty = true;
      continue;
    }
    await settleFailure(workspace, relativePath, release);
    return { _tag: "failed", message: fileEntryErrorMessage(cause, resolve) };
  }
}

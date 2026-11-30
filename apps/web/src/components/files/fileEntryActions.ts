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

// A rename writes moved drafts after it lands. A later action in the workspace waits for every
// earlier rename to finish, so none of those writes recreates a path moved or gone since.
interface RenameInFlight {
  readonly to: string;
  readonly landed: Promise<boolean>;
}
const renamesInFlight = new Map<string, Set<RenameInFlight>>();
const workspaceKey = ({ environmentId, cwd }: FileEntryWorkspace) =>
  JSON.stringify([environmentId, cwd]);

/** The renames still running when the user picked an entry, in the order they started. */
export type RenameBasis = ReadonlyArray<RenameInFlight>;

export function renameBasis(workspace: FileEntryWorkspace): RenameBasis {
  return [...(renamesInFlight.get(workspaceKey(workspace)) ?? [])];
}

/**
 * Waits for every earlier rename, then says whether `path` was the new name of a rename in
 * `basis` that did not land: the tree showed it at once, so the path named an entry that never
 * came to be. The latest rename in `basis` to name the path decides.
 */
async function namedByFailedRename(
  workspace: FileEntryWorkspace,
  basis: RenameBasis,
  path: string,
): Promise<boolean> {
  await Promise.all(renameBasis(workspace).map((rename) => rename.landed));
  const landed = await Promise.all(basis.map((rename) => rename.landed));
  const latest = basis.findLastIndex((rename) => isAtOrBelow(path, rename.to));
  return latest !== -1 && !landed[latest];
}

function trackRename(workspace: FileEntryWorkspace, to: string): (landed: boolean) => void {
  const key = workspaceKey(workspace);
  let finish!: (landed: boolean) => void;
  const rename = {
    to,
    landed: new Promise<boolean>((resolve) => {
      finish = resolve;
    }),
  };
  const renames = renamesInFlight.get(key) ?? new Set<RenameInFlight>();
  renames.add(rename);
  renamesInFlight.set(key, renames);
  return (landed) => {
    renames.delete(rename);
    if (renames.size === 0) renamesInFlight.delete(key);
    finish(landed);
  };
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

function missing<A>(path: string, resolve: MessageResolver): FileEntryOutcome<A> {
  const name = path.split("/").at(-1) ?? path;
  return { _tag: "failed", message: resolve(msg("''{name}'' no longer exists.", { name })) };
}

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
  basis: RenameBasis = renameBasis(workspace),
): Promise<FileEntryOutcome<string>> {
  // The tree already shows earlier renames: a new entry at an old name waits for them to land.
  if (await namedByFailedRename(workspace, basis, input.parentPath))
    return missing(input.parentPath, resolve);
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
  basis: RenameBasis = renameBasis(workspace),
): Promise<
  FileEntryOutcome<ProjectRenameEntryResult & { readonly unsavedPaths: ReadonlyArray<string> }>
> {
  const earlier = namedByFailedRename(workspace, basis, relativePath);
  const parent = parentFolder(relativePath);
  const finish = trackRename(workspace, parent === "" ? newName : `${parent}/${newName}`);
  let landed = false;
  try {
    const outcome = await renameAfterEarlier(workspace, relativePath, newName, resolve, earlier);
    landed = outcome._tag === "done";
    return outcome;
  } finally {
    finish(landed);
  }
}

async function renameAfterEarlier(
  workspace: FileEntryWorkspace,
  relativePath: string,
  newName: string,
  resolve: MessageResolver,
  earlier: Promise<boolean>,
): Promise<
  FileEntryOutcome<ProjectRenameEntryResult & { readonly unsavedPaths: ReadonlyArray<string> }>
> {
  const { environmentId, cwd } = workspace;
  const affected = savesAtOrBelow(workspace, relativePath);
  // Pending edits are written first, so they move with their files.
  const release = await holdFileSaves(affected, { flush: true });
  if (await earlier) {
    release();
    return missing(relativePath, resolve);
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
  // A file held since it vanished has nothing of its own to write unless it has unsaved edits,
  // so the file renamed onto its path saves.
  if (
    moved.some((file) => file.path === to) ||
    !getUnsavedProjectFileQueryData(environmentId, cwd, to)
  )
    releaseRetired(workspace, to);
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
  basis: RenameBasis = renameBasis(workspace),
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
    if (await namedByFailedRename(workspace, basis, relativePath)) {
      release();
      return missing(relativePath, resolve);
    }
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

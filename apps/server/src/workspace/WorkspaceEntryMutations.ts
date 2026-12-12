// oxlint-disable effecttsgo/node-builtin-import -- No-follow opens, exclusive creates and lstat are missing from Effect's FileSystem; random temp names.
// Atelier fork: create, rename and delete workspace entries from the Files panel.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";

import {
  GIT_VCS_KIND,
  PROJECT_ENTRY_PATH_MAX_LENGTH,
  type ProjectCreateEntryInput,
  type ProjectDeleteEntryInput,
  ProjectEntryFailure,
  type ProjectEntryResult,
  type ProjectRenameEntryInput,
  type ProjectRenameEntryResult,
  type VcsError,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import { makeIsServerInternalPath } from "../auth/serverInternalPaths.ts";
import * as ServerConfig from "../config.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as KnownWorkspaces from "./KnownWorkspaces.ts";
import * as WorkspaceEntries from "./WorkspaceEntries.ts";
import { isInGitFolder } from "./WorkspaceFileSystem.ts";
import * as WorkspacePaths from "./WorkspacePaths.ts";

export class WorkspaceEntryMutationError extends Schema.TaggedError<WorkspaceEntryMutationError>()(
  "WorkspaceEntryMutationError",
  {
    failure: ProjectEntryFailure,
    relativePath: Schema.String,
    detail: Schema.optional(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    const reason = {
      invalid_name: "is not a valid name",
      entry_exists: "already exists",
      entry_missing: "does not exist",
      not_empty: "is a folder that is not empty",
      outside_root: "is outside the workspace",
      vcs_failed: "could not be renamed by version control",
      operation_failed: "could not be changed",
    }[this.failure];
    return `'${this.relativePath}' ${reason}${this.detail ? `: ${this.detail}` : "."}`;
  }
}

export class WorkspaceEntryMutations extends Context.Service<
  WorkspaceEntryMutations,
  {
    readonly create: (
      input: ProjectCreateEntryInput,
    ) => Effect.Effect<ProjectEntryResult, WorkspaceEntryMutationError>;
    readonly rename: (
      input: ProjectRenameEntryInput,
    ) => Effect.Effect<ProjectRenameEntryResult, WorkspaceEntryMutationError>;
    readonly delete: (
      input: ProjectDeleteEntryInput,
    ) => Effect.Effect<ProjectEntryResult, WorkspaceEntryMutationError>;
  }
>()("t3/workspace/WorkspaceEntryMutations") {}

const errnoCode = (cause: unknown) => (cause as NodeJS.ErrnoException | undefined)?.code;

/** Two spellings of one name on a filesystem that ignores case and Unicode normalization. */
const sameNameIgnoringCase = (left: string, right: string) =>
  left.normalize("NFC").toLowerCase() === right.normalize("NFC").toLowerCase();

const vcsDetail = (error: VcsError | { readonly message: string }) =>
  "detail" in error && typeof error.detail === "string" ? error.detail : error.message;

/** @public */
export const make = Effect.gen(function* () {
  const path = yield* Path.Path;
  const workspacePaths = yield* WorkspacePaths.WorkspacePaths;
  const knownWorkspaces = yield* KnownWorkspaces.KnownWorkspaces;
  const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
  const vcsRegistry = yield* VcsDriverRegistry.VcsDriverRegistry;
  const isServerInternalPath = yield* makeIsServerInternalPath;
  const config = yield* ServerConfig.ServerConfig;
  // One action at a time per workspace, as disk resolves it: a conflict check only holds until
  // the next action's rename, and a slow VCS rename in one workspace never holds up the others.
  // Nested workspaces share entries, so an action also takes the lock of every root above or
  // below its own that is in use, in one order so two never wait on each other.
  const locks = new Map<string, { readonly lock: Semaphore.Semaphore; users: number }>();
  const oneAtATime = <A, E, R>(
    effect: Effect.Effect<A, E, R>,
    input: { readonly cwd: string },
  ): Effect.Effect<A, E, R> =>
    Effect.promise(() => NodeFSP.realpath(input.cwd).catch(() => path.resolve(input.cwd))).pipe(
      Effect.flatMap((root) => {
        if (!locks.has(root)) locks.set(root, { lock: Semaphore.makeUnsafe(1), users: 0 });
        const roots = [...locks.keys()]
          .filter(
            (other) =>
              KnownWorkspaces.isWithinRoot(path, other, root) ||
              KnownWorkspaces.isWithinRoot(path, root, other),
          )
          .sort();
        for (const other of roots) locks.get(other)!.users++;
        // Interrupted halfway, the disk work would go on with its lock already released.
        return roots
          .reduceRight(
            (inner, other) => locks.get(other)!.lock.withPermits(1)(inner),
            Effect.uninterruptible(effect),
          )
          .pipe(
            Effect.ensuring(
              Effect.sync(() => {
                for (const other of roots) {
                  const entry = locks.get(other)!;
                  if (--entry.users === 0) locks.delete(other);
                }
              }),
            ),
          );
      }),
    );

  const fail = (
    failure: ProjectEntryFailure,
    relativePath: string,
    extra: { readonly detail?: string; readonly cause?: unknown } = {},
  ) =>
    new WorkspaceEntryMutationError({
      failure,
      relativePath,
      ...(extra.detail === undefined ? {} : { detail: extra.detail }),
      ...(extra.cause === undefined ? {} : { cause: extra.cause }),
    });

  const tryFs = <A>(relativePath: string, run: () => Promise<A>) =>
    Effect.tryPromise({
      try: run,
      catch: (cause) =>
        fail(errnoCode(cause) === "ENOENT" ? "entry_missing" : "operation_failed", relativePath, {
          detail: (cause as Error).message,
          cause,
        }),
    });

  const lstatOrNull = (relativePath: string, target: string) =>
    tryFs(relativePath, () =>
      NodeFSP.lstat(target).catch((cause: unknown) => {
        if (errnoCode(cause) === "ENOENT") return null;
        throw cause;
      }),
    );

  /**
   * The entry's folder must resolve inside the root; the entry itself is not followed, so a
   * symbolic link is renamed or deleted as a link. Nothing inside Git's metadata or the server's
   * own state is touched.
   */
  const resolveEntry = Effect.fn("WorkspaceEntryMutations.resolveEntry")(function* (
    cwd: string,
    relativePath: string,
  ) {
    yield* knownWorkspaces
      .assertContains(cwd)
      .pipe(Effect.mapError((cause) => fail("outside_root", relativePath, { cause })));
    const target = yield* workspacePaths
      .resolveRelativePathWithinRoot({ workspaceRoot: cwd, relativePath })
      .pipe(Effect.mapError((cause) => fail("outside_root", relativePath, { cause })));
    const segments = path.relative(cwd, target.absolutePath).split(path.sep);
    const name = segments.at(-1)!;
    const realRoot = yield* tryFs(relativePath, () => NodeFSP.realpath(path.resolve(cwd)));
    const folder = yield* tryFs(relativePath, () =>
      NodeFSP.realpath(path.join(realRoot, ...segments.slice(0, -1))),
    );
    if (!KnownWorkspaces.isWithinRoot(path, folder, realRoot))
      return yield* fail("outside_root", relativePath);
    const folderStat = yield* tryFs(relativePath, () => NodeFSP.stat(folder));
    if (!folderStat.isDirectory()) return yield* fail("entry_missing", relativePath);
    const absolutePath = path.join(folder, name);
    yield* assertWritable(relativePath, [absolutePath, path.join(realRoot, ...segments)]);
    const parentRelativePath = target.relativePath.split("/").slice(0, -1).join("/");
    return { absolutePath, folder, name, relativePath: target.relativePath, parentRelativePath };
  });

  const assertWritable = Effect.fn("WorkspaceEntryMutations.assertWritable")(function* (
    relativePath: string,
    paths: ReadonlyArray<string>,
  ) {
    for (const checked of paths) {
      if (
        (yield* tryFs(relativePath, () => isInGitFolder(path, checked))) ||
        (yield* isServerInternalPath(checked))
      )
        return yield* fail("outside_root", relativePath);
    }
  });

  /** A folder that holds the server's own state or secrets must not move or go away. */
  const assertHoldsNoServerState = Effect.fn("WorkspaceEntryMutations.assertHoldsNoServerState")(
    function* (relativePath: string, absolutePath: string) {
      // The folder as disk spells it: a name differing only in case is the same folder here.
      const folder = yield* Effect.promise(() =>
        NodeFSP.realpath(absolutePath).catch(() => absolutePath),
      );
      for (const directory of [config.stateDir, config.secretsDir]) {
        const real = yield* Effect.promise(() =>
          NodeFSP.realpath(directory).catch(() => path.resolve(directory)),
        );
        if (KnownWorkspaces.isWithinRoot(path, real, folder))
          return yield* fail("outside_root", relativePath);
      }
    },
  );

  const siblingPath = (parentRelativePath: string, name: string) =>
    parentRelativePath === "" ? name : `${parentRelativePath}/${name}`;

  const create: WorkspaceEntryMutations["Service"]["create"] = Effect.fn(
    "WorkspaceEntryMutations.create",
  )(function* (input) {
    const requested = siblingPath(input.parentPath, input.name);
    // Read, rename and delete take paths up to this long, so nothing longer is created.
    if (requested.length > PROJECT_ENTRY_PATH_MAX_LENGTH)
      return yield* fail("invalid_name", requested);
    const entry = yield* resolveEntry(input.cwd, requested);
    // The name must stay one entry in the folder the client chose, `..` or not.
    if (path.basename(entry.absolutePath) !== input.name)
      return yield* fail("invalid_name", requested);
    if ((yield* lstatOrNull(entry.relativePath, entry.absolutePath)) !== null)
      return yield* fail("entry_exists", entry.relativePath);
    yield* Effect.tryPromise({
      try: async () => {
        if (input.kind === "directory") {
          await NodeFSP.mkdir(entry.absolutePath);
          return;
        }
        const handle = await NodeFSP.open(
          entry.absolutePath,
          NodeFS.constants.O_WRONLY |
            NodeFS.constants.O_CREAT |
            NodeFS.constants.O_EXCL |
            (NodeFS.constants.O_NOFOLLOW ?? 0),
        );
        await handle.close();
      },
      catch: (cause) =>
        fail(errnoCode(cause) === "EEXIST" ? "entry_exists" : "operation_failed", requested, {
          detail: (cause as Error).message,
          cause,
        }),
    });
    yield* workspaceEntries.refresh(input.cwd);
    return { relativePath: entry.relativePath };
  }, oneAtATime);

  const renameOnDisk = (relativePath: string, from: string, to: string) =>
    tryFs(relativePath, () => NodeFSP.rename(from, to));

  const rename: WorkspaceEntryMutations["Service"]["rename"] = Effect.fn(
    "WorkspaceEntryMutations.rename",
  )(function* (input) {
    const source = yield* resolveEntry(input.cwd, input.relativePath);
    const sourceStat = yield* lstatOrNull(source.relativePath, source.absolutePath);
    if (sourceStat === null) return yield* fail("entry_missing", source.relativePath);
    if (sourceStat.isDirectory())
      yield* assertHoldsNoServerState(source.relativePath, source.absolutePath);
    const relativePath = siblingPath(source.parentRelativePath, input.newName);
    if (input.newName === source.name) return { relativePath };
    if (relativePath.length > PROJECT_ENTRY_PATH_MAX_LENGTH)
      return yield* fail("invalid_name", relativePath);
    const destination = path.join(source.folder, input.newName);
    if (path.dirname(destination) !== source.folder || path.basename(destination) !== input.newName)
      return yield* fail("invalid_name", relativePath);
    yield* assertWritable(relativePath, [destination]);

    // A filesystem that ignores case finds the source under its new spelling.
    const destinationStat = yield* lstatOrNull(relativePath, destination);
    // Hard links share an inode too; only a folder that lists no entry by the new name exactly
    // ignores case.
    const caseOnly =
      destinationStat !== null &&
      destinationStat.dev === sourceStat.dev &&
      destinationStat.ino === sourceStat.ino &&
      sameNameIgnoringCase(source.name, input.newName) &&
      !(yield* tryFs(source.relativePath, () => NodeFSP.readdir(source.folder))).includes(
        input.newName,
      );
    if (destinationStat !== null && !caseOnly) return yield* fail("entry_exists", relativePath);

    const handle = yield* vcsRegistry
      .detect({ cwd: source.folder })
      .pipe(
        Effect.mapError((error) =>
          fail("vcs_failed", source.relativePath, { detail: vcsDetail(error), cause: error }),
        ),
      );
    const vcsFailed = (error: VcsError | { readonly message: string }) =>
      fail("vcs_failed", source.relativePath, { detail: vcsDetail(error), cause: error });

    const result = yield* Effect.gen(function* () {
      if (handle?.kind === GIT_VCS_KIND) {
        const git = (operation: string, args: ReadonlyArray<string>) =>
          handle.driver
            .execute({
              operation: `WorkspaceEntryMutations.${operation}`,
              cwd: source.folder,
              args: ["--literal-pathspecs", ...args],
            })
            .pipe(Effect.mapError(vcsFailed));
        const trackedPaths = (name: string) =>
          git("trackedPaths", ["ls-files", "-z", "--cached", "--", name]);
        // A path deleted on disk but staged still holds content `git mv` would replace, under any
        // spelling the repository treats as the same name.
        const ignoreCase = yield* handle.driver
          .execute({
            operation: "WorkspaceEntryMutations.ignoreCase",
            cwd: source.folder,
            args: ["config", "--bool", "core.ignorecase"],
            allowNonZeroExit: true,
          })
          .pipe(
            Effect.map((output) => output.stdout.trim() === "true"),
            Effect.orElseSucceed(() => false),
          );
        const staged = yield* handle.driver
          .execute({
            operation: "WorkspaceEntryMutations.trackedPaths",
            cwd: source.folder,
            args: [
              "ls-files",
              "-z",
              "--cached",
              "--",
              `:(literal${ignoreCase ? ",icase" : ""})${input.newName}`,
            ],
          })
          .pipe(Effect.mapError(vcsFailed));
        if (!caseOnly && staged.stdout.length > 0) return yield* fail("entry_exists", relativePath);
        const tracked = yield* trackedPaths(source.name);
        if (tracked.stdout.length > 0) {
          // `-k` skips a conflicted file while its folder still moves, leaving the conflict behind.
          const unmerged = yield* git("unmergedPaths", [
            "ls-files",
            "-z",
            "--unmerged",
            "--",
            source.name,
          ]);
          if (unmerged.stdout.length > 0)
            return yield* fail("vcs_failed", source.relativePath, {
              detail: `Resolve the merge conflicts in ${source.name} first.`,
            });
          // `-k` moves a folder whose tracked file was deleted on disk, which plain `git mv`
          // refuses; that file stays a deletion at its old path. It skips any other error too, so
          // the move is checked afterwards.
          const move = Effect.fn("WorkspaceEntryMutations.moveTracked")(function* (
            from: string,
            to: string,
          ) {
            yield* git("moveTracked", ["mv", "-k", "--", from, to]);
            const left = yield* lstatOrNull(source.relativePath, path.join(source.folder, from));
            const arrived = yield* lstatOrNull(source.relativePath, path.join(source.folder, to));
            if (left !== null || arrived === null)
              return yield* fail("vcs_failed", source.relativePath, {
                detail: `Git could not move ${from} to ${to}.`,
              });
          });
          // `git mv Docs docs` fails on a filesystem that ignores case; a free name between works.
          if (caseOnly) {
            // Short, so a name near the length limit still has a free spelling between.
            const temporary = `.t3-rename-${NodeCrypto.randomBytes(6).toString("hex")}`;
            if ((yield* lstatOrNull(relativePath, path.join(source.folder, temporary))) !== null)
              return yield* fail("entry_exists", siblingPath(source.parentRelativePath, temporary));
            yield* move(source.name, temporary);
            // Its tracked files may all be deletions left at the old name, which Git won't move.
            if ((yield* trackedPaths(temporary)).stdout.length > 0)
              yield* move(temporary, input.newName);
            else
              yield* renameOnDisk(
                source.relativePath,
                path.join(source.folder, temporary),
                destination,
              );
          } else {
            yield* move(source.name, input.newName);
          }
          return { relativePath };
        }
        yield* renameOnDisk(source.relativePath, source.absolutePath, destination);
        return { relativePath };
      }
      if (handle !== null) {
        const renamePath = handle.driver.workflow?.renamePath;
        if (renamePath === undefined) {
          yield* renameOnDisk(source.relativePath, source.absolutePath, destination);
          return { relativePath, vcsRenameUnrecorded: true };
        }
        yield* renamePath({
          cwd: source.folder,
          oldPath: source.absolutePath,
          newPath: destination,
        }).pipe(Effect.mapError(vcsFailed));
        return { relativePath };
      }
      yield* renameOnDisk(source.relativePath, source.absolutePath, destination);
      return { relativePath };
      // A failed VCS command may already have moved entries, so the index rescans either way.
    }).pipe(Effect.ensuring(workspaceEntries.refresh(input.cwd)));
    return result;
  }, oneAtATime);

  const remove: WorkspaceEntryMutations["Service"]["delete"] = Effect.fn(
    "WorkspaceEntryMutations.delete",
  )(function* (input) {
    const entry = yield* resolveEntry(input.cwd, input.relativePath);
    const stat = yield* lstatOrNull(entry.relativePath, entry.absolutePath);
    if (stat === null) return yield* fail("entry_missing", entry.relativePath);
    if (stat.isDirectory()) yield* assertHoldsNoServerState(entry.relativePath, entry.absolutePath);
    yield* Effect.tryPromise({
      try: () =>
        !stat.isDirectory()
          ? NodeFSP.unlink(entry.absolutePath)
          : input.recursive
            ? NodeFSP.rm(entry.absolutePath, { recursive: true })
            : NodeFSP.rmdir(entry.absolutePath),
      catch: (cause) => {
        const code = errnoCode(cause);
        return fail(
          code === "ENOTEMPTY" || code === "EEXIST"
            ? "not_empty"
            : code === "ENOENT"
              ? "entry_missing"
              : "operation_failed",
          entry.relativePath,
          { detail: (cause as Error).message, cause },
        );
      },
    }).pipe(Effect.ensuring(workspaceEntries.refresh(input.cwd)));
    return { relativePath: entry.relativePath };
  }, oneAtATime);

  return WorkspaceEntryMutations.of({ create, rename, delete: remove });
});

export const layer = Layer.effect(WorkspaceEntryMutations, make);

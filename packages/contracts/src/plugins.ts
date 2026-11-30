import * as Schema from "effect/Schema";

import { IsoDateTime, NonNegativeInt, TrimmedNonEmptyString } from "./baseSchemas.ts";
import { VcsDriverKind } from "./vcs.ts";

// Atelier fork: plugins are folders under `<T3 home>/plugins/<id>/` with a declarative
// `plugin.json`. The server runs their commands; clients only see the summary below.

export const PLUGIN_PROTOCOL = "t3-plugin/1";
export const PLUGIN_MANIFEST_FILE_NAME = "plugin.json";

export const PluginKind = Schema.Literals(["vcs"]);
export type PluginKind = typeof PluginKind.Type;

export const VcsPluginCheckpointStrategy = Schema.Literals(["native", "changed-files", "full"]);
export type VcsPluginCheckpointStrategy = typeof VcsPluginCheckpointStrategy.Type;

/** An argv array: no shell runs it, and a placeholder never splits into several arguments. */
const PluginArgv = Schema.Array(Schema.String.check(Schema.isMaxLength(4_096))).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(64),
);

export const VcsPluginCommands = Schema.Struct({
  status: PluginArgv,
  refList: Schema.optionalKey(PluginArgv),
  commit: Schema.optionalKey(PluginArgv),
  push: Schema.optionalKey(PluginArgv),
  pull: Schema.optionalKey(PluginArgv),
  worktreeCreate: Schema.optionalKey(PluginArgv),
  worktreeRemove: Schema.optionalKey(PluginArgv),
  /** Uncommitted changes as a patch, for writing a commit message. */
  diff: Schema.optionalKey(PluginArgv),
  /** Recent commit subjects, so written messages follow the repository's style. */
  log: Schema.optionalKey(PluginArgv),
  /** Starts a branch from the checkout and switches to it, keeping uncommitted changes. */
  branchCreate: Schema.optionalKey(PluginArgv),
  /** Renames a branch, such as a new worktree's temporary one once its thread has a name. */
  branchRename: Schema.optionalKey(PluginArgv),
  /** Fetches a branch from the remote without touching the checkout, for "Start from remote". */
  fetchBase: Schema.optionalKey(PluginArgv),
  /** The patch from the merge base with `{baseRef}` to the checkout, for the diff panel. */
  branchDiff: Schema.optionalKey(PluginArgv),
  /** The branch's commits since `{baseRef}`, newest first, for the diff panel. */
  commitList: Schema.optionalKey(PluginArgv),
  /** One commit's patch, for the diff panel. */
  commitDiff: Schema.optionalKey(PluginArgv),
  /** The revision the branch left `{baseRef}` at, for the unchanged lines around a change. */
  mergeBase: Schema.optionalKey(PluginArgv),
  /** Checks an existing ref out into a new worktree, to bring back one that was removed. */
  worktreeAttach: Schema.optionalKey(PluginArgv),
  worktreeList: Schema.optionalKey(PluginArgv),
  checkpointCapture: Schema.optionalKey(PluginArgv),
  checkpointDiff: Schema.optionalKey(PluginArgv),
  checkpointRestore: Schema.optionalKey(PluginArgv),
  checkpointDelete: Schema.optionalKey(PluginArgv),
  changedFiles: Schema.optionalKey(PluginArgv),
  readFile: Schema.optionalKey(PluginArgv),
  /** Files that differ between two revisions, so `changed-files` snapshots on each compare. */
  revisionFiles: Schema.optionalKey(PluginArgv),
});
export type VcsPluginCommands = typeof VcsPluginCommands.Type;
export type VcsPluginCommandName = keyof VcsPluginCommands;

export const VcsPluginManifest = Schema.Struct({
  protocol: Schema.Literal(PLUGIN_PROTOCOL),
  kind: Schema.Literal("vcs"),
  id: VcsDriverKind,
  label: TrimmedNonEmptyString.check(Schema.isMaxLength(64)),
  icon: Schema.optionalKey(TrimmedNonEmptyString),
  check: PluginArgv,
  detect: Schema.Struct({
    // Not trimmed: a marker is matched as written, so the manifest's own check sees what it says.
    markers: Schema.Array(Schema.String.check(Schema.isMinLength(1))).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(8),
    ),
  }),
  /**
   * Strategies T3 may use, in order. By default, those the commands allow: `native`, then
   * `changed-files`; `full` must be listed. A name this server does not know is skipped.
   */
  checkpoints: Schema.optionalKey(Schema.Array(Schema.String)),
  commands: VcsPluginCommands,
});
export type VcsPluginManifest = typeof VcsPluginManifest.Type;

// What each operation prints on stdout, when it is JSON. Fields T3 can infer are optional.
// Other commands print text: a patch, one subject per line, or a single revision.

export const PluginCheckOutput = Schema.Struct({
  version: Schema.String,
  problems: Schema.Array(Schema.String),
});
export type PluginCheckOutput = typeof PluginCheckOutput.Type;

// Kept as printed: a name can start or end with a space.
const PluginPath = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(4_096));

export const VcsPluginStatusOutput = Schema.Struct({
  ref: Schema.NullOr(TrimmedNonEmptyString),
  /** The checked-out ref is the repository's default one. */
  default: Schema.optionalKey(Schema.Boolean),
  hasPrimaryRemote: Schema.optionalKey(Schema.Boolean),
  files: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        path: PluginPath,
        insertions: Schema.optionalKey(NonNegativeInt),
        deletions: Schema.optionalKey(NonNegativeInt),
        /** A file the VCS does not track yet, so cleanup's tracked-changes rule ignores it. */
        untracked: Schema.optionalKey(Schema.Boolean),
      }),
    ),
  ),
  hasUpstream: Schema.optionalKey(Schema.Boolean),
  aheadCount: Schema.optionalKey(NonNegativeInt),
  behindCount: Schema.optionalKey(NonNegativeInt),
});
export type VcsPluginStatusOutput = typeof VcsPluginStatusOutput.Type;

export const VcsPluginRefsOutput = Schema.Struct({
  refs: Schema.Array(
    Schema.Struct({
      name: TrimmedNonEmptyString,
      current: Schema.optionalKey(Schema.Boolean),
      default: Schema.optionalKey(Schema.Boolean),
      remote: Schema.optionalKey(Schema.Boolean),
      remoteName: Schema.optionalKey(TrimmedNonEmptyString),
    }),
  ),
});
export type VcsPluginRefsOutput = typeof VcsPluginRefsOutput.Type;

export const VcsPluginCommitOutput = Schema.Struct({
  commitSha: Schema.optionalKey(TrimmedNonEmptyString),
  subject: Schema.optionalKey(TrimmedNonEmptyString),
});

export const VcsPluginPushOutput = Schema.Struct({
  branch: Schema.optionalKey(TrimmedNonEmptyString),
  upstreamBranch: Schema.optionalKey(TrimmedNonEmptyString),
});

/** Defaults: pulled, onto the ref `status` reports. */
export const VcsPluginPullOutput = Schema.Struct({
  status: Schema.optionalKey(Schema.Literals(["pulled", "skipped_up_to_date"])),
  ref: Schema.optionalKey(TrimmedNonEmptyString),
  upstreamRef: Schema.optionalKey(Schema.NullOr(TrimmedNonEmptyString)),
});

/** Only when the VCS named the new branch other than `{newRef}`. */
export const VcsPluginWorktreeCreateOutput = Schema.Struct({
  ref: Schema.optionalKey(TrimmedNonEmptyString),
});

export const VcsPluginWorktreeListOutput = Schema.Struct({
  worktrees: Schema.Array(
    Schema.Struct({
      path: PluginPath,
      /** The ref checked out there, so its branch can name the worktree. */
      ref: Schema.optionalKey(TrimmedNonEmptyString),
    }),
  ),
});

const ISO_DATE_TIME =
  /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;

// `Date.parse` alone takes "0", and rolls February 30 over to March.
const isIsoDateTime = (time: string) => {
  const match = ISO_DATE_TIME.exec(time);
  if (match === null || Number.isNaN(Date.parse(time))) return false;
  const [year, month, day] = match.slice(1, 4).map(Number) as [number, number, number];
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
  return days !== undefined && day >= 1 && day <= days;
};

export const VcsPluginCommitListOutput = Schema.Struct({
  commits: Schema.Array(
    Schema.Struct({
      revision: TrimmedNonEmptyString,
      /** The revision the commit's patch starts from, for the unchanged lines around a change. */
      parent: Schema.optionalKey(TrimmedNonEmptyString),
      subject: Schema.String,
      /** ISO 8601, so the commit menu can say how long ago. */
      time: Schema.String.check(Schema.makeFilter(isIsoDateTime)),
    }),
  ),
});

export const VcsPluginChangedFileStatus = Schema.Literals(["modified", "added", "deleted"]);
export type VcsPluginChangedFileStatus = typeof VcsPluginChangedFileStatus.Type;

export const VcsPluginChangedFilesOutput = Schema.Struct({
  /** The revision the paths changed from; `readFile` reads unchanged files there. */
  revision: TrimmedNonEmptyString,
  files: Schema.Array(
    Schema.Struct({
      path: PluginPath,
      status: VcsPluginChangedFileStatus,
      /** The file at `revision` is executable, so a restored copy is too. */
      executable: Schema.optionalKey(Schema.Boolean),
      /** The path at `revision` is a symbolic link, and `readFile` prints its target. */
      symlink: Schema.optionalKey(Schema.Boolean),
    }),
  ),
});
export type VcsPluginChangedFilesOutput = typeof VcsPluginChangedFilesOutput.Type;

/** A regular file, an executable one, or a symbolic link, as Git writes them. */
const VcsPluginFileMode = Schema.Literals(["100644", "100755", "120000"]);

export const VcsPluginRevisionFilesOutput = Schema.Struct({
  files: Schema.Array(
    Schema.Struct({
      path: PluginPath,
      status: VcsPluginChangedFileStatus,
      /**
       * Only commits that came from elsewhere changed the file, such as a pull, none made in this
       * checkout: a turn's changes leave it out, as Git's leave out what a fetch brought in.
       */
      external: Schema.optionalKey(Schema.Boolean),
      /** Git's mode at each revision where the file exists there, so a mode change shows. */
      fromMode: Schema.optionalKey(VcsPluginFileMode),
      toMode: Schema.optionalKey(VcsPluginFileMode),
    }),
  ),
});
export type VcsPluginRevisionFilesOutput = typeof VcsPluginRevisionFilesOutput.Type;

// What clients see.

export const PluginStatus = Schema.Literals([
  "checking",
  "available",
  "unavailable",
  "invalid",
  "disabled",
]);
export type PluginStatus = typeof PluginStatus.Type;

export const PluginSummary = Schema.Struct({
  /** The manifest id, or the folder name when the manifest cannot be read. */
  id: TrimmedNonEmptyString,
  kind: PluginKind,
  label: TrimmedNonEmptyString,
  enabled: Schema.Boolean,
  status: PluginStatus,
  version: Schema.NullOr(Schema.String),
  /** Manifest errors and the problems `check` printed, for Settings. */
  problems: Schema.Array(Schema.String),
  /** Parts of the manifest this server ignored, such as an unknown command or a typo in one. */
  notes: Schema.optionalKey(Schema.Array(Schema.String)),
  /**
   * Projects in a subfolder of this plugin's repository whose turns get no checkpoint: the
   * plugin offers only native snapshots, and those cover the whole repository.
   */
  uncheckpointedProjects: Schema.optionalKey(
    Schema.Array(Schema.Struct({ projectId: TrimmedNonEmptyString, title: Schema.String })),
  ),
  /** The last operation that failed, such as output that broke the contract. */
  lastError: Schema.NullOr(
    Schema.Struct({ operation: Schema.String, message: Schema.String, at: IsoDateTime }),
  ),
  /** SVG markup from the plugin folder, shown as an image. */
  iconSvg: Schema.NullOr(Schema.String),
  checkpoints: Schema.Array(VcsPluginCheckpointStrategy),
  supportsWorktrees: Schema.Boolean,
  checkedAt: Schema.NullOr(IsoDateTime),
});
export type PluginSummary = typeof PluginSummary.Type;

export const PluginListResult = Schema.Struct({
  plugins: Schema.Array(PluginSummary),
  /** Where the server keeps plugins, so Settings can say where they went. */
  directory: Schema.String,
});
export type PluginListResult = typeof PluginListResult.Type;

export const PluginListInput = Schema.Struct({});
export const PluginImportInput = Schema.Struct({
  /** A folder on the environment's machine. */
  path: TrimmedNonEmptyString.check(Schema.isMaxLength(4_096)),
});
export type PluginImportInput = typeof PluginImportInput.Type;
export const PluginIdInput = Schema.Struct({ id: TrimmedNonEmptyString });
export type PluginIdInput = typeof PluginIdInput.Type;
export const PluginSetEnabledInput = Schema.Struct({
  id: TrimmedNonEmptyString,
  enabled: Schema.Boolean,
});
export type PluginSetEnabledInput = typeof PluginSetEnabledInput.Type;

export class PluginError extends Schema.TaggedError<PluginError>()("PluginError", {
  operation: Schema.String,
  pluginId: Schema.optional(Schema.String),
  detail: Schema.String,
}) {
  override get message(): string {
    return this.detail;
  }
}

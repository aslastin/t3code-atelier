import * as Schema from "effect/Schema";

import { TrimmedNonEmptyString } from "./baseSchemas.ts";

// Atelier fork: create, rename and delete workspace entries from the Files panel.

export const PROJECT_ENTRY_PATH_MAX_LENGTH = 512;
const ENTRY_NAME_MAX_LENGTH = 255;

/** Why a name cannot be one entry in its parent folder, or null when it can. */
export function projectEntryNameProblem(
  name: string,
): "empty" | "separator" | "relative" | "too_long" | null {
  if (name.trim().length === 0) return "empty";
  // `\` separates folders on Windows hosts, and the client cannot tell which host it talks to.
  if (/[/\\\0]/.test(name)) return "separator";
  if (name === "." || name === "..") return "relative";
  if (name.length > ENTRY_NAME_MAX_LENGTH) return "too_long";
  return null;
}

const ProjectEntryName = Schema.String.check(
  Schema.makeFilter((name: string) => projectEntryNameProblem(name) === null, {
    expected: "one file or folder name",
  }),
);

const ProjectEntryPath = Schema.NonEmptyString.check(
  Schema.isMaxLength(PROJECT_ENTRY_PATH_MAX_LENGTH),
);

export const ProjectCreateEntryInput = Schema.Struct({
  cwd: TrimmedNonEmptyString,
  /** The folder to create in, relative to `cwd`; empty for the root. Untrimmed: `docs ` is not `docs`. */
  parentPath: Schema.String.check(Schema.isMaxLength(PROJECT_ENTRY_PATH_MAX_LENGTH)),
  name: ProjectEntryName,
  kind: Schema.Literals(["file", "directory"]),
});
export type ProjectCreateEntryInput = typeof ProjectCreateEntryInput.Type;

export const ProjectRenameEntryInput = Schema.Struct({
  cwd: TrimmedNonEmptyString,
  relativePath: ProjectEntryPath,
  /** The new name in the same folder. */
  newName: ProjectEntryName,
});
export type ProjectRenameEntryInput = typeof ProjectRenameEntryInput.Type;

export const ProjectDeleteEntryInput = Schema.Struct({
  cwd: TrimmedNonEmptyString,
  relativePath: ProjectEntryPath,
  /** False refuses a folder that is not empty, so the client can warn before deleting it. */
  recursive: Schema.Boolean,
});
export type ProjectDeleteEntryInput = typeof ProjectDeleteEntryInput.Type;

export const ProjectEntryResult = Schema.Struct({
  relativePath: Schema.NonEmptyString,
});
export type ProjectEntryResult = typeof ProjectEntryResult.Type;

export const ProjectRenameEntryResult = Schema.Struct({
  relativePath: Schema.NonEmptyString,
  /** The repository's VCS plugin cannot rename, so only the files on disk moved. */
  vcsRenameUnrecorded: Schema.optionalKey(Schema.Boolean),
});
export type ProjectRenameEntryResult = typeof ProjectRenameEntryResult.Type;

export const ProjectEntryFailure = Schema.Literals([
  "invalid_name",
  "entry_exists",
  "entry_missing",
  "not_empty",
  "outside_root",
  "vcs_failed",
  "operation_failed",
]);
export type ProjectEntryFailure = typeof ProjectEntryFailure.Type;

export class ProjectEntryError extends Schema.TaggedError<ProjectEntryError>()(
  "ProjectEntryError",
  {
    failure: ProjectEntryFailure,
    relativePath: Schema.String,
    /** The VCS or filesystem's own reason, such as a failed command's last stderr line. */
    detail: Schema.optional(Schema.String),
    message: TrimmedNonEmptyString,
  },
) {}

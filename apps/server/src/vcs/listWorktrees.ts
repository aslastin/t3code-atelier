import {
  GIT_VCS_KIND,
  GitCommandError,
  VcsUnsupportedOperationError,
  type VcsWorkflowCommandError,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";

import type * as GitVcsDriver from "./GitVcsDriver.ts";
import type * as VcsDriverRegistry from "./VcsDriverRegistry.ts";

/**
 * Worktrees of the checkout at `cwd`, as the VCS that owns it lists them. Needs only the driver
 * registry, so services below the Git workflow (known workspaces) can ask too. Kept apart from
 * the workflow service: the Git driver loads known workspaces, and the workflow loads the driver.
 */
export const makeListWorktrees =
  (
    registry: VcsDriverRegistry.VcsDriverRegistry["Service"],
    git: GitVcsDriver.GitVcsDriver["Service"],
  ) =>
  (cwd: string): Effect.Effect<ReadonlyArray<string>, VcsWorkflowCommandError> => {
    const operation = "GitWorkflowService.listWorktrees";
    if (!registry.hasAdditionalDrivers) return git.listWorktreePaths(cwd);
    return registry.resolve({ cwd }).pipe(
      Effect.mapError(
        (cause) =>
          new GitCommandError({
            operation,
            command: "vcs-route",
            cwd,
            detail: "Failed to resolve the VCS driver for this Git command.",
            cause,
          }),
      ),
      Effect.flatMap((handle): Effect.Effect<ReadonlyArray<string>, VcsWorkflowCommandError> =>
        handle.kind === GIT_VCS_KIND
          ? git.listWorktreePaths(cwd)
          : (handle.driver.workflow?.listWorktrees?.({ cwd }) ??
            Effect.fail(
              new VcsUnsupportedOperationError({
                kind: handle.kind,
                operation,
                detail: "The selected VCS driver does not support this operation.",
              }),
            )),
      ),
    );
  };

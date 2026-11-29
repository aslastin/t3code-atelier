import {
  type CommandId,
  type GitRunStackedActionResult,
  type RepositoryIdentity,
  type ThreadId,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as RepositoryIdentityResolver from "../project/RepositoryIdentityResolver.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";

export interface CreatedPullRequestKey {
  readonly host: string;
  readonly repository: string;
  readonly number: number;
  readonly url: string;
}

export function createdPullRequestKey(
  result: Pick<GitRunStackedActionResult, "pr">,
  /** Of the repository the action ran in, which a tracked repository does not share with its project. */
  identity: RepositoryIdentity | null | undefined,
): CreatedPullRequestKey | null {
  const { status, number, url } = result.pr;
  if ((status !== "created" && status !== "opened_existing") || number === undefined || !url) {
    return null;
  }
  const parsed = sourceControlDefinitions.parseChangeRequestUrl(url)?.link;
  if (parsed !== undefined) {
    return { host: parsed.host, repository: parsed.repository, number: parsed.number, url };
  }
  const kind = identity?.provider;
  const repository = sourceControlDefinitions.repositorySelector(identity);
  if (!identity || kind === undefined || repository === null) return null;
  return {
    host: sourceControlDefinitions.changeRequestHost(identity, kind),
    repository: repository.toLowerCase(),
    number,
    url,
  };
}

/**
 * Never fails: the git action already succeeded and its result is on its way to the client, so
 * a link that cannot be made is logged and dropped.
 */
export const linkCreatedPullRequest: <E>(input: {
  readonly threadId: ThreadId;
  /** Where the action ran. */
  readonly cwd: string;
  readonly result: Pick<GitRunStackedActionResult, "pr">;
  readonly commandId: Effect.Effect<CommandId, E>;
}) => Effect.Effect<
  void,
  never,
  | Orchestrator.OrchestratorV2
  | ProjectService.ProjectService
  | RepositoryIdentityResolver.RepositoryIdentityResolver
  | FileSystem.FileSystem
> = Effect.fn("linkCreatedPullRequest")(
  function* <E>(input: {
    readonly threadId: ThreadId;
    readonly cwd: string;
    readonly result: Pick<GitRunStackedActionResult, "pr">;
    readonly commandId: Effect.Effect<CommandId, E>;
  }) {
    const identities = yield* RepositoryIdentityResolver.RepositoryIdentityResolver;
    const engine = yield* Orchestrator.OrchestratorV2;
    const projects = yield* ProjectService.ProjectService;
    const thread = yield* engine
      .getThreadShell(input.threadId)
      .pipe(Effect.map(Option.fromNullishOr));
    if (Option.isNone(thread)) return;
    const project = Option.getOrUndefined(yield* projects.getShell(thread.value.projectId));
    const actionIdentity = yield* identities.resolve(input.cwd);
    const key = createdPullRequestKey(input.result, actionIdentity ?? project?.repositoryIdentity);
    if (key === null) return;
    // Atelier fork: a host plugin's pull request is followed by the thread's own branch only, so
    // one created in a repository the thread only tracks would stay as it was created. It is
    // linked as discovery links one: made in the thread's own folder on disk, and in the
    // repository the project's folder names now, which a remote changed since may not be.
    const parsed = sourceControlDefinitions.parseChangeRequestUrl(key.url);
    if (parsed?.definition.changeRequestsOpenInBrowser === true) {
      const fileSystem = yield* FileSystem.FileSystem;
      const onDisk = (folder: string) =>
        fileSystem.realPath(folder).pipe(Effect.orElseSucceed(() => folder));
      const own = thread.value.worktreePath ?? project?.workspaceRoot;
      const ownIdentity = own === undefined ? null : yield* identities.resolve(own);
      const projectIdentity =
        project === undefined
          ? null
          : yield* identities.resolve(project.workspaceRoot, { refresh: true });
      if (
        actionIdentity == null ||
        ownIdentity == null ||
        projectIdentity == null ||
        (actionIdentity.rootPath !== undefined && ownIdentity.rootPath !== undefined
          ? (yield* onDisk(actionIdentity.rootPath)) !== (yield* onDisk(ownIdentity.rootPath))
          : actionIdentity.canonicalKey !== ownIdentity.canonicalKey) ||
        sourceControlDefinitions.canonicalRepositoryKey(
          `${parsed.link.host}/${parsed.link.repository}`,
        ) !== sourceControlDefinitions.canonicalRepositoryKey(projectIdentity.canonicalKey)
      )
        return;
    }
    const commandId = yield* input.commandId;
    yield* engine
      .dispatch({
        type: "thread.pull-request.link",
        commandId,
        threadId: input.threadId,
        ...key,
        source: "created",
      })
      .pipe(Effect.asVoid);
  },
  (effect, input) =>
    effect.pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.failCause(cause as Cause.Cause<never>)
          : Effect.logWarning("failed to link created pull request to thread", {
              threadId: input.threadId,
            }),
      ),
    ),
);

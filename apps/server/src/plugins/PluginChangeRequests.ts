// @effect-diagnostics nodeBuiltinImport:off -- A random name for the body's temporary file.
import * as NodeCrypto from "node:crypto";
import * as NodeOS from "node:os";

import {
  GIT_VCS_KIND,
  GitCommandError,
  GitManagerError,
  type SourceControlProviderError,
  type SourceControlProviderInfo,
} from "@t3tools/contracts";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import type { GitBranchPullRequest, GitCreatePullRequestResult } from "../git/GitManager.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import { HostPluginDrivers } from "./HostPluginDrivers.ts";
import { VcsPluginDrivers } from "./VcsPluginDrivers.ts";

const LOOKUP_TTL = Duration.seconds(60);
const NO_ANSWER_TTL = Duration.seconds(5);
const LOOKUP_CAPACITY = 2_048;

export type PluginChangeRequestError =
  | SourceControlProviderError
  | GitManagerError
  | GitCommandError;

/**
 * Atelier fork: change requests in a VCS plugin's repository. Git's own flow reads git state at
 * every step, so a plugin's repository goes through the host plugin that serves it here instead.
 */
export class PluginChangeRequests extends Context.Service<
  PluginChangeRequests,
  {
    /** Whether `cwd` is in a VCS plugin's repository, whose change requests are read here. */
    readonly handles: (cwd: string) => Effect.Effect<boolean>;
    /**
     * The host plugin serving the repository at `cwd`, and whether it can create. `refresh` reads
     * the folder's remotes again, as before anything is pushed for a change request.
     */
    readonly host: (
      cwd: string,
      options?: { readonly refresh?: boolean },
    ) => Effect.Effect<{
      readonly provider: SourceControlProviderInfo;
      /** The remote that names the repository on that host. */
      readonly remoteUrl: string;
      readonly creates: boolean;
    } | null>;
    /**
     * Whether the host of that kind is a host plugin that can create a change request. Undefined
     * for a host T3 Code ships.
     */
    readonly hostCreates: (kind: string) => boolean | undefined;
    /** The branch the repository's VCS marks as default, to open a change request against. */
    readonly defaultBranch: (cwd: string) => Effect.Effect<string | null>;
    /** The branch's change request as its host finds it, in any state. */
    readonly find: (input: {
      readonly cwd: string;
      readonly branch: string;
      readonly refresh?: boolean | undefined;
    }) => Effect.Effect<GitBranchPullRequest | null, SourceControlProviderError>;
    /** Opens the branch's change request, or returns the one already open. */
    readonly create: (input: {
      readonly cwd: string;
      readonly branch: string;
      readonly baseBranch: string;
      readonly title: string;
      readonly body: string;
      readonly draft?: boolean | undefined;
    }) => Effect.Effect<GitCreatePullRequestResult, PluginChangeRequestError>;
    /**
     * As Git's `createPullRequest`: pushes the checked-out branch when it has unpushed work, then
     * opens its change request against `baseBranch` or the default branch.
     */
    readonly pushAndCreate: (input: {
      readonly cwd: string;
      readonly title: string;
      readonly body: string;
      readonly baseBranch?: string | undefined;
      readonly draft?: boolean | undefined;
    }) => Effect.Effect<GitCreatePullRequestResult, PluginChangeRequestError>;
  }
>()("t3/plugins/PluginChangeRequests") {}

const make = Effect.gen(function* () {
  const registry = yield* VcsDriverRegistry.VcsDriverRegistry;
  const providers = yield* SourceControlProviderRegistry.SourceControlProviderRegistry;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const vcsPlugins = Option.getOrUndefined(yield* Effect.serviceOption(VcsPluginDrivers));
  const hostPlugins = Option.getOrUndefined(yield* Effect.serviceOption(HostPluginDrivers));

  const pluginHandle = Effect.fnUntraced(function* (cwd: string) {
    if (vcsPlugins === undefined || !vcsPlugins.hasAny()) return null;
    const handle = yield* registry.detect({ cwd }).pipe(Effect.orElseSucceed(() => null));
    return handle !== null &&
      handle.kind !== GIT_VCS_KIND &&
      vcsPlugins.describe(handle.kind) !== undefined
      ? handle
      : null;
  });

  const hostCreates = (kind: string) => {
    const entry = hostPlugins?.entries().find((host) => host.kind === kind);
    return entry === undefined
      ? undefined
      : entry.instance !== null && entry.commands.includes("createChangeRequest");
  };

  const failure = (operation: string, cwd: string, detail: string) =>
    new GitManagerError({ operation, cwd, detail });

  const lookup = Effect.fn("PluginChangeRequests.lookup")(function* (key: string) {
    const [cwd = "", branch = ""] = key.split("\0");
    const handle = yield* providers.resolveHandle({ cwd });
    if (handle.context === null) return null;
    const [found] = yield* handle.provider.listChangeRequests({
      cwd,
      // Named outright: another VCS's branch may hold a colon, which Git reads as an owner.
      source: { refName: branch },
      headSelector: branch,
      state: "all",
      limit: 1,
    });
    if (found === undefined) return null;
    const link = sourceControlDefinitions.parseChangeRequestUrl(found.url)?.link;
    return {
      number: found.number,
      title: found.title,
      url: found.url,
      baseRef: found.baseRefName,
      headRef: found.headRefName,
      state: found.state,
      updatedAt: null,
      closedAt: found.closedAt ?? null,
      mergedAt: found.mergedAt ?? null,
      headSha: found.headSha ?? null,
      // As a project's key for a plugin host: the repository under the host's web address.
      repositoryKey: link === undefined ? null : `${link.host}/${link.repository}`,
    } satisfies GitBranchPullRequest;
  });
  const lookups = yield* Cache.makeWith(lookup, {
    capacity: LOOKUP_CAPACITY,
    // "None" is kept only briefly, so a host imported or a change request opened elsewhere
    // shows soon.
    timeToLive: (exit) =>
      Exit.isSuccess(exit) ? (exit.value === null ? NO_ANSWER_TTL : LOOKUP_TTL) : Duration.zero,
  });
  // A plugin imported, removed or turned off changes which host answers, or whether one does.
  if (hostPlugins !== undefined)
    yield* Stream.runForEach(hostPlugins.changes, () => Cache.invalidateAll(lookups)).pipe(
      Effect.forkScoped,
    );

  const find: PluginChangeRequests["Service"]["find"] = Effect.fn("PluginChangeRequests.find")(
    function* (input) {
      const key = `${input.cwd}\0${input.branch}`;
      if (input.refresh === true) {
        // Which host serves the folder is kept for a few seconds too: a remote changed since
        // must not leave the previous repository answering.
        yield* providers.resolveHandle({ cwd: input.cwd, refresh: true });
        yield* Cache.invalidate(lookups, key);
      }
      return yield* Cache.get(lookups, key);
    },
  );

  const defaultBranch: PluginChangeRequests["Service"]["defaultBranch"] = Effect.fn(
    "PluginChangeRequests.defaultBranch",
  )(function* (cwd) {
    const listRefs = (yield* pluginHandle(cwd))?.driver.workflow?.listRefs;
    if (listRefs === undefined) return null;
    const refs = yield* listRefs({ cwd, refKind: "local" }).pipe(
      Effect.map((listed) => listed.refs),
      Effect.orElseSucceed(() => []),
    );
    return refs.find((ref) => ref.isDefault)?.name ?? null;
  });

  const create: PluginChangeRequests["Service"]["create"] = Effect.fn(
    "PluginChangeRequests.create",
  )(function* (input) {
    const existing = yield* find({ cwd: input.cwd, branch: input.branch, refresh: true });
    if (existing?.state === "open")
      return {
        status: "opened_existing" as const,
        url: existing.url,
        number: existing.number,
        baseBranch: existing.baseRef,
        headBranch: existing.headRef,
        title: existing.title,
      };
    const handle = yield* providers.resolveHandle({ cwd: input.cwd });
    // The body reaches the host's command as a file, never as an argument.
    const bodyFile = path.join(NodeOS.tmpdir(), `t3code-pr-body-${NodeCrypto.randomUUID()}.md`);
    yield* fileSystem
      .writeFileString(bodyFile, input.body)
      .pipe(
        Effect.mapError(() =>
          failure("createPullRequest", input.cwd, "Failed to write pull request body temp file."),
        ),
      );
    yield* handle.provider
      .createChangeRequest({
        cwd: input.cwd,
        baseRefName: input.baseBranch,
        source: { refName: input.branch },
        headSelector: input.branch,
        title: input.title,
        bodyFile,
        ...(input.draft === true ? { draft: true } : {}),
      })
      .pipe(Effect.ensuring(fileSystem.remove(bodyFile, { force: true }).pipe(Effect.ignore)));
    // The change request exists by now, so a failed lookup only loses its link.
    const created = yield* find({ cwd: input.cwd, branch: input.branch, refresh: true }).pipe(
      Effect.orElseSucceed(() => null),
    );
    return created === null
      ? {
          status: "created" as const,
          baseBranch: input.baseBranch,
          headBranch: input.branch,
          title: input.title,
        }
      : {
          status: "created" as const,
          url: created.url,
          number: created.number,
          baseBranch: created.baseRef,
          headBranch: created.headRef,
          title: created.title,
        };
  });

  const host: PluginChangeRequests["Service"]["host"] = Effect.fn("PluginChangeRequests.host")(
    function* (cwd, options) {
      const handle = yield* providers
        .resolveHandle({ cwd, ...(options?.refresh === true ? { refresh: true } : {}) })
        .pipe(Effect.orElseSucceed(() => null));
      const context = handle?.context ?? null;
      if (context === null) return null;
      return {
        provider: context.provider,
        remoteUrl: context.remoteUrl,
        creates: hostCreates(context.provider.kind) === true,
      };
    },
  );

  return PluginChangeRequests.of({
    handles: Effect.fnUntraced(function* (cwd) {
      return (yield* pluginHandle(cwd)) !== null;
    }),
    host,
    hostCreates,
    defaultBranch,
    find,
    create,
    pushAndCreate: Effect.fn("PluginChangeRequests.pushAndCreate")(function* (input) {
      const operation = "createPullRequest";
      const handle = yield* pluginHandle(input.cwd);
      const ops = handle?.driver.workflow;
      if (ops?.status === undefined)
        return yield* failure(operation, input.cwd, "No VCS plugin answers for this folder.");
      // Refused before the push: a host that only finds change requests cannot open one.
      const serving = yield* host(input.cwd, { refresh: true });
      if (serving?.creates !== true)
        return yield* failure(
          operation,
          input.cwd,
          serving === null
            ? "No host plugin serves this repository."
            : `The ${serving.provider.name} plugin has no createChangeRequest command.`,
        );
      if (
        input.draft === true &&
        (yield* providers.resolveHandle({ cwd: input.cwd })).provider.createsDraftChangeRequests !==
          true
      )
        return yield* failure(
          operation,
          input.cwd,
          `The ${serving.provider.name} plugin cannot open a draft.`,
        );
      const status = yield* ops.status({ cwd: input.cwd });
      const branch = status.refName;
      if (branch === null)
        return yield* failure(operation, input.cwd, "No branch is checked out here.");
      const baseBranch = input.baseBranch ?? (yield* defaultBranch(input.cwd));
      if (baseBranch === null)
        return yield* failure(
          operation,
          input.cwd,
          "The repository's default branch is unknown. Name the base branch.",
        );
      if (baseBranch === branch)
        return yield* failure(
          operation,
          input.cwd,
          `${branch} is the base branch. Check out a feature branch first.`,
        );
      if (!status.hasUpstream || status.aheadCount > 0) {
        if (ops.push === undefined)
          return yield* failure(
            operation,
            input.cwd,
            `${branch} has work that is not pushed, and its VCS plugin cannot push.`,
          );
        yield* ops.push({ cwd: input.cwd });
        // The push went to the remote as it was then: one changed meanwhile names a repository
        // the branch may not be in.
        const pushed = yield* host(input.cwd, { refresh: true });
        if (
          pushed?.remoteUrl !== serving.remoteUrl ||
          pushed.provider.kind !== serving.provider.kind
        )
          return yield* failure(
            operation,
            input.cwd,
            `The repository's remote changed while ${branch} was pushed. Try again.`,
          );
      }
      return yield* create({ ...input, branch, baseBranch });
    }),
  });
});

export const layer = Layer.effect(PluginChangeRequests, make);

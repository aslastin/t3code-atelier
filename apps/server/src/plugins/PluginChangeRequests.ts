// oxlint-disable effecttsgo/node-builtin-import -- A random name for the body's temporary file.
import * as NodeCrypto from "node:crypto";
import * as NodeOS from "node:os";

import {
  GIT_VCS_KIND,
  GitCommandError,
  GitManagerError,
  SourceControlProviderError,
  type ChangeRequest,
  type SourceControlProviderInfo,
} from "@t3tools/contracts";
import { UNKNOWN_BASE_BRANCH } from "@t3tools/source-control-core/shared/hostPlugin";
import * as Cache from "effect/Cache";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";

import type {
  GitBranchPullRequest,
  GitCreatePullRequestResult,
  PluginPullRequestRead,
} from "../git/GitManager.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProjectConfig from "../vcs/VcsProjectConfig.ts";
import { HostPluginDrivers } from "./HostPluginDrivers.ts";
import { pluginMarksBeforeGit, VcsPluginDrivers } from "./VcsPluginDrivers.ts";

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
     * Whether `cwd` is a checkout the driver registry keeps from Git: another driver's, or one
     * an installed plugin marks while that plugin is off or unavailable. A Git repository around
     * it is another repository, so nothing of Git's is looked up or pushed from there.
     */
    readonly withheldFromGit: (cwd: string) => Effect.Effect<boolean>;
    /**
     * The host plugin serving the repository at `cwd`, and whether it can create. `refresh` reads
     * the folder's remotes again, as before anything is pushed for a change request.
     */
    readonly host: (
      cwd: string,
      options?: { readonly refresh?: boolean },
    ) => Effect.Effect<{
      readonly provider: SourceControlProviderInfo;
      /** The host and the repository on it, to tell whether a later look names the same one. */
      readonly repository: string;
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
      /** As `host` gave it: the answer is refused when another repository gave it. */
      readonly repository?: string | undefined;
    }) => Effect.Effect<GitBranchPullRequest | null, SourceControlProviderError>;
    /**
     * The change request a number, `#number` or link names, read from the repository's host
     * plugin with the branch it is from, for checking it out.
     */
    readonly read: (input: {
      readonly cwd: string;
      readonly reference: string;
    }) => Effect.Effect<ChangeRequest, SourceControlProviderError>;
    /** Whether the host plugin of that kind reads a change request by its number. */
    readonly readsByNumber: (kind: string) => boolean;
    /**
     * Change request `number` of the repository at `cwd` in any state, as `found`: null when the
     * host has none by that number. Null itself when the folder's host is not the plugin of
     * `kind`, or that plugin has no `findByNumber`. `found.headRef` is absent when the host printed
     * no `head`.
     */
    readonly findByNumber: (input: {
      readonly cwd: string;
      readonly kind: string;
      readonly number: number;
    }) => Effect.Effect<
      { readonly found: PluginPullRequestRead | null } | null,
      SourceControlProviderError
    >;
    /**
     * Opens the branch's change request, or returns the one already open. With `repository`, as
     * `host` gave it before the branch was pushed, only in that repository: a remote changed
     * since names one the branch may not be in.
     */
    readonly create: (input: {
      readonly cwd: string;
      readonly branch: string;
      readonly baseBranch: string;
      readonly title: string;
      readonly body: string;
      readonly draft?: boolean | undefined;
      readonly repository?: string | undefined;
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

const branchPullRequestOf = (found: ChangeRequest): GitBranchPullRequest => {
  const link = sourceControlDefinitions.parseChangeRequestUrl(found.url)?.link;
  return {
    number: found.number,
    title: found.title,
    url: found.url,
    baseRef: found.baseRefName,
    headRef: found.headRefName,
    state: found.state,
    updatedAt: Option.match(found.updatedAt, {
      onNone: () => null,
      onSome: DateTime.formatIso,
    }),
    closedAt: found.closedAt ?? null,
    mergedAt: found.mergedAt ?? null,
    headSha: found.headSha ?? null,
    changes: found.changes,
    ...(found.isDraft === undefined ? {} : { isDraft: found.isDraft }),
    ...(found.mergeable === undefined ? {} : { mergeable: found.mergeable }),
    ...(found.mergeBlockedReason === undefined
      ? {}
      : { mergeBlockedReason: found.mergeBlockedReason }),
    ...(found.conflicting === undefined ? {} : { conflicting: found.conflicting }),
    // As a project's key for a plugin host: the repository under the host's web address.
    repositoryKey: link === undefined ? null : `${link.host}/${link.repository}`,
  };
};

const make = Effect.gen(function* () {
  const registry = yield* VcsDriverRegistry.VcsDriverRegistry;
  const providers = yield* SourceControlProviderRegistry.SourceControlProviderRegistry;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const vcsPlugins = Option.getOrUndefined(yield* Effect.serviceOption(VcsPluginDrivers));
  const hostPlugins = Option.getOrUndefined(yield* Effect.serviceOption(HostPluginDrivers));
  const projectConfig = yield* VcsProjectConfig.make;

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

  // Two spellings of a remote, or the same remotes listed in another order, are one repository.
  const repositoryOf = (
    context: SourceControlProviderRegistry.SourceControlProviderHandle["context"],
  ) =>
    context === null
      ? null
      : `${context.provider.kind}\0${
          sourceControlDefinitions
            .get(context.provider.kind)
            .repositoryKeyFromRemoteUrl?.(context.remoteUrl) ?? context.remoteUrl.trim()
        }`;

  const lookupWith = Effect.fn("PluginChangeRequests.lookupWith")(function* (
    handle: SourceControlProviderRegistry.SourceControlProviderHandle,
    cwd: string,
    branch: string,
  ) {
    if (handle.context === null) return null;
    const [found] = yield* handle.provider.listChangeRequests({
      cwd,
      // Named outright: another VCS's branch may hold a colon, which Git reads as an owner.
      source: { refName: branch },
      headSelector: branch,
      state: "all",
      limit: 1,
    });
    return found === undefined ? null : branchPullRequestOf(found);
  });
  // An answer counts only if the folder still names the repository that was asked: a remote
  // changed while the host answered would pair one repository's number with another's link.
  const stillServes = Effect.fnUntraced(function* (
    handle: SourceControlProviderRegistry.SourceControlProviderHandle,
    cwd: string,
  ) {
    const live = yield* providers.resolveHandle({ cwd, refresh: true });
    return repositoryOf(live.context) === repositoryOf(handle.context);
  });
  const remoteChanged = (cwd: string, kind: SourceControlProviderInfo["kind"]) =>
    new SourceControlProviderError({
      provider: kind,
      operation: "listChangeRequests",
      cwd,
      detail: "The repository's remote changed during this action. Try again.",
    });

  const lookup = Effect.fn("PluginChangeRequests.lookup")(function* (key: string) {
    const [cwd = "", branch = ""] = key.split("\0");
    return yield* lookupWith(yield* providers.resolveHandle({ cwd }), cwd, branch);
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
      if (input.repository !== undefined) {
        // Asked of the one host this look found, so the answer is that repository's or none.
        const handle = yield* providers.resolveHandle({ cwd: input.cwd, refresh: true });
        if (repositoryOf(handle.context) !== input.repository)
          return yield* remoteChanged(input.cwd, handle.provider.kind);
        const found = yield* lookupWith(handle, input.cwd, input.branch).pipe(
          Effect.ensuring(Cache.invalidate(lookups, key)),
        );
        if (!(yield* stillServes(handle, input.cwd)))
          return yield* remoteChanged(input.cwd, handle.provider.kind);
        return found;
      }
      if (input.refresh === true) {
        // Which host serves the folder is kept for a few seconds too: a remote changed since
        // must not leave the previous repository answering.
        yield* providers.resolveHandle({ cwd: input.cwd, refresh: true });
        yield* Cache.invalidate(lookups, key);
      }
      return yield* Cache.get(lookups, key);
    },
  );

  const hostDriver = (kind: string) =>
    hostPlugins?.entries().find((host) => host.kind === kind)?.instance ?? null;
  const readsByNumber = (kind: string) => hostDriver(kind)?.findByNumber != null;

  const findByNumber: PluginChangeRequests["Service"]["findByNumber"] = Effect.fn(
    "PluginChangeRequests.findByNumber",
  )(function* (input) {
    const read = hostDriver(input.kind)?.findByNumber;
    if (read == null) return null;
    const handle = yield* providers.resolveHandle({ cwd: input.cwd, refresh: true });
    if (handle.provider.kind !== input.kind || handle.context === null) return null;
    const found = yield* read({ cwd: input.cwd, context: handle.context, number: input.number });
    // The link names the repository asked; a remote changed meanwhile may have answered.
    if (!(yield* stillServes(handle, input.cwd))) return null;
    if (found === null) return { found: null };
    const { headRef, ...rest } = branchPullRequestOf(found);
    return {
      found: {
        ...rest,
        ...(headRef === UNKNOWN_BASE_BRANCH ? {} : { headRef }),
        titled: found.titled,
      },
    };
  });

  const read: PluginChangeRequests["Service"]["read"] = Effect.fn("PluginChangeRequests.read")(
    function* (input) {
      const handle = yield* providers.resolveHandle({ cwd: input.cwd, refresh: true });
      const found = yield* handle.provider.getChangeRequest(input);
      // The link names the repository asked; a remote changed meanwhile may have answered.
      if (!(yield* stillServes(handle, input.cwd)))
        return yield* remoteChanged(input.cwd, handle.provider.kind);
      return found;
    },
  );

  const defaultBranch: PluginChangeRequests["Service"]["defaultBranch"] = Effect.fn(
    "PluginChangeRequests.defaultBranch",
  )(function* (cwd) {
    const listRefs = (yield* pluginHandle(cwd))?.driver.workflow?.listRefs;
    if (listRefs === undefined) return null;
    const refs = yield* listRefs({ cwd, refKind: "local", live: true }).pipe(
      Effect.map((listed) => listed.refs),
      Effect.orElseSucceed(() => []),
    );
    return refs.find((ref) => ref.isDefault)?.name ?? null;
  });

  const create: PluginChangeRequests["Service"]["create"] = Effect.fn(
    "PluginChangeRequests.create",
  )(function* (input) {
    // One look at which host serves the folder answers for the whole create: the lookup, the
    // command and the link all name the repository it found, whatever a remote says later.
    const handle = yield* providers.resolveHandle({ cwd: input.cwd, refresh: true });
    if (input.repository !== undefined && repositoryOf(handle.context) !== input.repository)
      return yield* failure(
        "createPullRequest",
        input.cwd,
        `The repository's remote changed while ${input.branch} was pushed. Try again.`,
      );
    const key = `${input.cwd}\0${input.branch}`;
    const existing = yield* lookupWith(handle, input.cwd, input.branch).pipe(
      Effect.ensuring(Cache.invalidate(lookups, key)),
    );
    // The lookup took its time, and the command works in the checkout as it is by now: a remote
    // changed meanwhile would answer, or open the change request, elsewhere than the link says.
    if (!(yield* stillServes(handle, input.cwd)))
      return yield* failure(
        "createPullRequest",
        input.cwd,
        "The repository's remote changed during this action. Try again.",
      );
    if (existing?.state === "open")
      return {
        status: "opened_existing" as const,
        url: existing.url,
        number: existing.number,
        baseBranch: existing.baseRef,
        headBranch: existing.headRef,
        title: existing.title,
      };
    // So would another branch checked out meanwhile, for a command that reads the checkout's.
    const readStatus = (yield* pluginHandle(input.cwd))?.driver.workflow?.status;
    const checkedOut =
      readStatus === undefined ? input.branch : (yield* readStatus({ cwd: input.cwd })).refName;
    if (checkedOut !== input.branch)
      return yield* failure(
        "createPullRequest",
        input.cwd,
        `${checkedOut ?? "Another revision"} was checked out during this action, which is for ${input.branch}. Check out ${input.branch}, then try again.`,
      );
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
    const created = yield* lookupWith(handle, input.cwd, input.branch).pipe(
      Effect.orElseSucceed(() => null),
      Effect.ensuring(Cache.invalidate(lookups, key)),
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
        repository: repositoryOf(context) ?? "",
        creates: hostCreates(context.provider.kind) === true,
      };
    },
  );

  return PluginChangeRequests.of({
    handles: Effect.fnUntraced(function* (cwd) {
      return (yield* pluginHandle(cwd)) !== null;
    }),
    withheldFromGit: Effect.fnUntraced(function* (cwd) {
      // A folder `.t3code/vcs.json` pins to another VCS is not Git's, even on a host with no
      // plugin for that VCS: the registry has no driver to answer for it there.
      const pinned = yield* projectConfig.resolveKind({ cwd });
      if (pinned !== "auto" && pinned !== "unknown" && pinned !== GIT_VCS_KIND) return true;
      const markers = vcsPlugins?.installedMarkers() ?? [];
      if (markers.length === 0) return false;
      // The registry answers next: a folder pinned to Git is Git's.
      const handle = yield* registry.detect({ cwd }).pipe(Effect.orElseSucceed(() => null));
      if (handle !== null) return handle.kind !== GIT_VCS_KIND;
      // No driver at all is also a bare Git project, which only a plugin's marker rules out.
      return yield* pluginMarksBeforeGit(fileSystem, path, cwd, markers);
    }),
    host,
    hostCreates,
    defaultBranch,
    find,
    read,
    readsByNumber,
    findByNumber,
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
      const draftless =
        input.draft === true &&
        (yield* providers.resolveHandle({ cwd: input.cwd })).provider.createsDraftChangeRequests !==
          true;
      const status = yield* ops.status({ cwd: input.cwd });
      const branch = status.refName;
      // Refused before the push too, unless the branch's change request is open already: there
      // is none to open then, and the caller says with that one's link that it is no draft.
      if (
        draftless &&
        (branch === null ||
          (yield* find({ cwd: input.cwd, branch, repository: serving.repository }))?.state !==
            "open")
      )
        return yield* failure(
          operation,
          input.cwd,
          `The ${serving.provider.name} plugin cannot open a draft.`,
        );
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
        // The push takes the checked-out branch: another one checked out while the base was
        // read is what went out, and the change request would be for the wrong one.
        const pushedFrom = (yield* ops.status({ cwd: input.cwd })).refName;
        if (pushedFrom !== branch)
          return yield* failure(
            operation,
            input.cwd,
            `${pushedFrom ?? "Another revision"} was checked out while ${branch} was pushed. Check out ${branch}, then try again.`,
          );
      }
      // The push went to the remote as it was before it: the create holds to that one.
      return yield* create({ ...input, branch, baseBranch, repository: serving.repository });
    }),
  });
});

export const layer = Layer.effect(PluginChangeRequests, make);

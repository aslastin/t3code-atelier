import {
  HostPluginCreateChangeRequestOutput,
  HostPluginFindByBranchOutput,
  SourceControlProviderError,
  SourceControlProviderKind,
  type ChangeRequest,
  type HostPluginDefinitionData,
  type HostPluginManifest,
  type VcsError,
} from "@t3tools/contracts";
import { providerAuth } from "@t3tools/source-control-core/server/discovery";
import type { SourceControlDriverInstance } from "@t3tools/source-control-core/server/driver";
import * as SourceControlProvider from "@t3tools/source-control-core/server/SourceControlProvider";
import {
  compileRemoteMatch,
  definitionFromManifest,
  hostPluginWebUrl,
  remoteMatchGroups,
} from "@t3tools/source-control-core/shared/hostPlugin";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { makePluginCommandRunner } from "./pluginCommandRunner.ts";
import { usesPlaceholder } from "./pluginManifest.ts";

// Atelier fork: a host plugin as a source control driver. It creates change requests and finds
// one by branch; reading one inside the app is not a plugin command yet, so `pullRequests` is
// null and clients open its change requests in the browser.

/** What a change request reads as while the host has not said which branch it targets. */
const UNKNOWN_BASE_BRANCH = "?";
// A host may not list a change request the moment it is created.
const CREATED_VISIBLE_FOR_MS = 2 * 60_000;

export interface ManifestSourceControlDriverInput {
  readonly directory: string;
  readonly manifest: HostPluginManifest;
  /** The manifest as clients get it, which the host's links are built from. */
  readonly data: HostPluginDefinitionData;
  readonly reportError: (operation: string, message: string) => Effect.Effect<void>;
}

interface CreatedChangeRequest {
  readonly number: number;
  readonly url: string;
  readonly title: string;
  readonly base: string;
  readonly atMs: number;
}

export const makeManifestSourceControlDriver = Effect.fn("ManifestSourceControlDriver.make")(
  function* (input: ManifestSourceControlDriverInput) {
    const { manifest } = input;
    const kind = SourceControlProviderKind.make(manifest.id);
    const runner = yield* makePluginCommandRunner(input);
    const pattern = compileRemoteMatch(manifest.remotes.match);
    const commands = manifest.commands ?? {};
    const shortLabel = manifest.changeRequest?.shortLabel ?? "PR";
    // Keyed by remote and branch, so every checkout of the repository sees what one created.
    const created = new Map<string, CreatedChangeRequest>();

    type Context = SourceControlProvider.SourceControlProviderContext | undefined;
    const branchKey = (cwd: string, context: Context, branch: string) =>
      `${context?.remoteUrl ?? cwd}\0${branch}`;
    const groupsOf = (context: Context) =>
      (context === undefined ? null : remoteMatchGroups(pattern, context.remoteUrl)) ?? {};
    const definition = definitionFromManifest(input.data);
    const webBase = hostPluginWebUrl(input.data.webUrl)?.base ?? null;
    /**
     * The branch a request is about. A VCS plugin's caller names it outright; Git's selector may
     * carry the fork's owner, which the host's one answer per branch is taken to be about.
     */
    const headOf = (request: {
      readonly headSelector: string;
      readonly source?: SourceControlProvider.SourceControlRefSelector;
    }) => ({
      branch: SourceControlProvider.sourceBranch(request),
      owner:
        request.source === undefined
          ? SourceControlProvider.parseSourceControlOwnerRef(request.headSelector)?.owner
          : request.source.owner,
    });
    /**
     * A change request's link, built from the manifest's `webUrl` and template, never taken from
     * the remote. What the command printed is used only when the template needs a repository the
     * remote did not name, and then only if it reads as this host's link to the same number.
     */
    const linkOf = (number: number, printed: string, context: Context): string | null => {
      const built = definition.changeRequestUrl({
        host: "",
        repository: groupsOf(context).repository ?? "",
        number,
      });
      if (built !== null) return built;
      // The printed link only names the repository: the link itself is built again from it.
      try {
        const link = definition.parseChangeRequestUrl(new URL(printed));
        const repository =
          webBase === null || link === null
            ? ""
            : link.repositoryUrl.slice(webBase.length).replace(/^\/+/, "");
        return link?.number === number
          ? definition.changeRequestUrl({ host: "", repository, number })
          : null;
      } catch {
        return null;
      }
    };
    const foreignLink = (operation: string, cwd: string, printed: string) =>
      input
        .reportError(
          operation,
          `Printed the link ${printed.slice(0, 200)}, which is not one changeRequestUrl builds.`,
        )
        .pipe(
          Effect.andThen(
            Effect.fail(
              new SourceControlProviderError({
                provider: kind,
                operation,
                cwd,
                detail: `The ${manifest.label} plugin printed a link that is not on ${manifest.webUrl}.`,
              }),
            ),
          ),
        );

    const failed =
      (operation: string, cwd: string) =>
      (cause: VcsError): SourceControlProviderError =>
        new SourceControlProviderError({
          provider: kind,
          operation,
          cwd,
          detail: cause._tag === "VcsUnsupportedOperationError" ? cause.detail : cause.message,
          cause,
        });
    const unsupported = (operation: string, cwd: string) =>
      new SourceControlProviderError({
        provider: kind,
        operation,
        cwd,
        detail: `${manifest.label} does not offer this through its plugin.`,
      });

    const listChangeRequests: SourceControlProvider.SourceControlProvider["Service"]["listChangeRequests"] =
      Effect.fn("ManifestSourceControlDriver.listChangeRequests")(function* (request) {
        const { branch, owner } = headOf(request);
        const key = branchKey(request.cwd, request.context, branch);
        const remembered = created.get(key);
        const now = yield* Clock.currentTimeMillis;
        if (remembered !== undefined && now - remembered.atMs > CREATED_VISIBLE_FOR_MS)
          created.delete(key);
        const fresh = remembered !== undefined && now - remembered.atMs <= CREATED_VISIBLE_FOR_MS;
        // Without the command, or while it fails, the host still knows what it just created.
        const printed = runner.has("findByBranch")
          ? yield* runner
              .runJson("findByBranch", HostPluginFindByBranchOutput, {
                cwd: request.cwd,
                values: { ...groupsOf(request.context), remoteBranch: branch },
              })
              .pipe(
                Effect.mapError(failed("listChangeRequests", request.cwd)),
                Effect.catchIf(
                  () => fresh,
                  () => Effect.succeed(null),
                ),
              )
          : null;
        // A host that still lists the branch's earlier, finished change request has not caught
        // up with the one just created.
        const found =
          printed !== null &&
          fresh &&
          printed.number !== remembered.number &&
          printed.state !== "open"
            ? null
            : printed;
        const url = found === null ? null : linkOf(found.number, found.url, request.context);
        if (found !== null && url === null)
          return yield* foreignLink("findByBranch", request.cwd, found.url);
        const changeRequest: ChangeRequest | null =
          found !== null && url !== null
            ? {
                provider: kind,
                number: found.number,
                title:
                  found.title?.trim() ||
                  (remembered?.number === found.number ? remembered.title : "") ||
                  `${shortLabel} #${found.number}`,
                url,
                baseRefName:
                  found.base ??
                  (remembered?.number === found.number ? remembered.base : UNKNOWN_BASE_BRANCH),
                headRefName: branch,
                state: found.state,
                updatedAt: Option.none(),
                ...(owner === undefined ? {} : { headRepositoryOwnerLogin: owner }),
              }
            : fresh
              ? {
                  provider: kind,
                  number: remembered.number,
                  title: remembered.title,
                  url: remembered.url,
                  baseRefName: remembered.base,
                  headRefName: branch,
                  state: "open",
                  updatedAt: Option.none(),
                  ...(owner === undefined ? {} : { headRepositoryOwnerLogin: owner }),
                }
              : null;
        return changeRequest !== null &&
          (request.state === "all" || request.state === changeRequest.state)
          ? [changeRequest]
          : [];
      });

    const sourceControl = SourceControlProvider.SourceControlProvider.of({
      kind,
      createsDraftChangeRequests: usesPlaceholder(commands.createChangeRequest, "draft"),
      // One branch has one change request here, so one selector is asked. Git puts the fork
      // owner's first when the branch is a fork's, and matches the answer against that owner.
      headBranchProbe: ({ headSelectors, ownerHeadSelector }) => ({
        headSelectors: [ownerHeadSelector ?? headSelectors[0]].flatMap(
          (selector) => selector ?? [],
        ),
        // Above the one answer a lookup gives, so it never reads as a full page.
        limit: 2,
      }),
      listChangeRequests,
      getChangeRequest: (request) => unsupported("getChangeRequest", request.cwd),
      createChangeRequest: Effect.fn("ManifestSourceControlDriver.createChangeRequest")(
        function* (request) {
          const operation = "createChangeRequest";
          if (!runner.has("createChangeRequest"))
            return yield* new SourceControlProviderError({
              provider: kind,
              operation,
              cwd: request.cwd,
              detail: `The ${manifest.label} plugin has no createChangeRequest command.`,
            });
          if (request.draft === true && !usesPlaceholder(commands.createChangeRequest, "draft"))
            return yield* new SourceControlProviderError({
              provider: kind,
              operation,
              cwd: request.cwd,
              detail: `The ${manifest.label} plugin cannot open a draft.`,
            });
          const { branch } = headOf(request);
          // Network work: no deadline, as a host's own CLI has none.
          const out = yield* runner
            .runJson("createChangeRequest", HostPluginCreateChangeRequestOutput, {
              cwd: request.cwd,
              values: {
                ...groupsOf(request.context),
                remoteBranch: branch,
                base: request.baseRefName,
                title: request.title,
                bodyFile: request.bodyFile,
                draft: request.draft === true ? "true" : "false",
              },
              timeoutMs: null,
            })
            .pipe(Effect.mapError(failed(operation, request.cwd)));
          const url = linkOf(out.number, out.url, request.context);
          if (url === null) return yield* foreignLink(operation, request.cwd, out.url);
          created.set(branchKey(request.cwd, request.context, branch), {
            number: out.number,
            url,
            title: request.title.trim() || `${shortLabel} #${out.number}`,
            base: request.baseRefName,
            atMs: yield* Clock.currentTimeMillis,
          });
        },
      ),
      getRepositoryCloneUrls: (request) => unsupported("getRepositoryCloneUrls", request.cwd),
      createRepository: (request) => unsupported("createRepository", request.cwd),
      // T3 Code asks the VCS for the default branch when the host does not name one.
      getDefaultBranch: Effect.fnUntraced(function* () {
        return yield* Effect.succeed(null);
      }),
      checkoutChangeRequest: (request) => unsupported("checkoutChangeRequest", request.cwd),
    });

    return {
      sourceControl,
      discovery: {
        type: "api",
        kind,
        label: manifest.label,
        installHint: `Import the ${manifest.label} plugin again.`,
        probeAuth: Effect.succeed(providerAuth({ status: "unknown" })),
      },
      pullRequests: null,
    } satisfies SourceControlDriverInstance;
  },
);

import * as AzureDevOps from "@t3tools/source-control-azure-devops/shared/definition";
import * as Bitbucket from "@t3tools/source-control-bitbucket/shared/definition";
import {
  makeSourceControlDefinitionRegistry,
  type SourceControlDefinition,
} from "@t3tools/source-control-core/shared/definition";
import * as CursorOrigin from "@t3tools/source-control-cursor-origin/shared/definition";
import * as Forgejo from "@t3tools/source-control-forgejo/shared/definition";
import * as GitCafe from "@t3tools/source-control-gitcafe/shared/definition";
import * as GitHub from "@t3tools/source-control-github/shared/definition";
import * as GitLab from "@t3tools/source-control-gitlab/shared/definition";
import * as TanStackSource from "@t3tools/source-control-tanstack-source/shared/definition";

export { canonicalizePullRequestUrl as canonicalizeGitCafePullRequestUrl } from "@t3tools/source-control-gitcafe/shared/definition";

/**
 * GitHub comes first as the client default for unknown hosts. GitCafe, TanStack Source and Origin
 * claim URLs first: GitHub and Forgejo accept the same routes on any hostname. GitLab's `/-/` routes
 * claim before GitHub's, which a nested project path can also match. TanStack Source is a
 * private beta: every reader knows its URLs, and only a server with its flag on offers the forge.
 */
/** Atelier fork: `plugins` are host plugins' definitions, listed and asked after the built-in hosts. */
export function makeBuiltInSourceControlDefinitions(
  plugins: ReadonlyArray<SourceControlDefinition> = [],
) {
  return makeSourceControlDefinitionRegistry(
    [
      GitHub.definition,
      CursorOrigin.definition,
      GitLab.definition,
      GitCafe.definition,
      TanStackSource.definition,
      Forgejo.definition,
      Bitbucket.definition,
      AzureDevOps.definition,
      ...plugins,
    ],
    {
      claimChangeRequestUrlsFirst: [
        // Atelier fork: a host plugin reads only links under its own web address, so it claims
        // them before GitHub and Forgejo, which read their routes on any hostname.
        ...plugins.map((definition) => definition.kind),
        GitCafe.definition.kind,
        TanStackSource.definition.kind,
        CursorOrigin.definition.kind,
        AzureDevOps.definition.kind,
        GitLab.definition.kind,
      ],
      recognizeRemotesIn: [
        GitCafe.definition.kind,
        TanStackSource.definition.kind,
        CursorOrigin.definition.kind,
        Forgejo.definition.kind,
        GitHub.definition.kind,
        GitLab.definition.kind,
        AzureDevOps.definition.kind,
        Bitbucket.definition.kind,
      ],
    },
  );
}

export const builtInSourceControlDefinitions = makeBuiltInSourceControlDefinitions();

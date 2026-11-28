import { GIT_VCS_KIND, type SourceControlProviderInfo } from "@t3tools/contracts";
import type { RepositoryVcs } from "@t3tools/source-control-core/shared/definition";

import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";

/**
 * Atelier fork: the host a remote is on, for a repository of the given VCS. A host plugin serves
 * only the VCS kinds it lists, and a VCS plugin's repository only has hosts that list it, so the
 * first host to claim a remote may not be the one that serves it. Null when none does.
 */
export const recognizeRemoteForVcs = (
  remoteUrl: string,
  vcs: RepositoryVcs,
): SourceControlProviderInfo | null => sourceControlDefinitions.recognizeRemote(remoteUrl, vcs);

/** The host of a Git repository's remote: never a host plugin that does not list Git. */
export const recognizeGitRemote = (remoteUrl: string) =>
  recognizeRemoteForVcs(remoteUrl, { kind: GIT_VCS_KIND, plugin: false });

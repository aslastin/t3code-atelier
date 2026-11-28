import { GIT_VCS_KIND, type SourceControlProviderInfo } from "@t3tools/contracts";
import {
  parseGitRemoteHost,
  unknownRemoteProvider,
} from "@t3tools/source-control-core/shared/definition";

import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";

/**
 * Atelier fork: the host a remote is on, for a repository of the given VCS. A host plugin serves
 * only the VCS kinds it lists, and a VCS plugin's repository only has hosts that list it, so the
 * first host to claim a remote may not be the one that serves it. Null when none does.
 */
export function recognizeRemoteForVcs(
  remoteUrl: string,
  vcs: { readonly kind: string; readonly plugin: boolean },
): SourceControlProviderInfo | null {
  const recognized = sourceControlDefinitions.recognizeRemote(remoteUrl);
  const remote = parseGitRemoteHost(remoteUrl);
  if (recognized === null || remote === null) return null;
  const serves = sourceControlDefinitions.find(recognized.kind)?.vcs;
  // A built-in or unknown host is Git's own.
  if (serves === undefined ? !vcs.plugin : serves.includes(vcs.kind)) return recognized;
  for (const definition of sourceControlDefinitions.definitions) {
    if (definition.vcs?.includes(vcs.kind) !== true) continue;
    const info = definition.recognizeRemote(remote);
    if (info !== null) return info;
  }
  return vcs.plugin ? null : unknownRemoteProvider(remote);
}

/** The host of a Git repository's remote: never a host plugin that does not list Git. */
export const recognizeGitRemote = (remoteUrl: string) =>
  recognizeRemoteForVcs(remoteUrl, { kind: GIT_VCS_KIND, plugin: false });

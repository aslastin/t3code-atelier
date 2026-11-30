import { GIT_VCS_KIND, type RepositoryIdentity } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import { VcsDriverRegistry } from "../vcs/VcsDriverRegistry.ts";
import { recognizeRemoteForVcs } from "./recognizeRemoteForVcs.ts";
import { VcsPluginDrivers } from "./VcsPluginDrivers.ts";

/**
 * Atelier fork: the identity of a VCS plugin's repository, from the first remote its plugin lists
 * (`origin` before others) that a host plugin serving that VCS claims. Null when no host claims it, and undefined when
 * `cwd` is not in a VCS plugin's repository, so Git answers as before.
 */
export const makePluginRepositoryIdentity = Effect.gen(function* () {
  const registry = yield* VcsDriverRegistry;
  const plugins = Option.getOrUndefined(yield* Effect.serviceOption(VcsPluginDrivers));

  return Effect.fn("pluginRepositoryIdentity.resolve")(function* (cwd: string) {
    if (plugins === undefined || !plugins.hasAny()) return undefined;
    const handle = yield* registry.detect({ cwd }).pipe(Effect.orElseSucceed(() => null));
    if (handle === null || handle.kind === GIT_VCS_KIND) return undefined;
    if (plugins.describe(handle.kind) === undefined) return undefined;
    const remotes = yield* handle.driver.listRemotes(cwd).pipe(
      Effect.map((listed) => listed.remotes),
      Effect.orElseSucceed(() => []),
    );
    // `origin` first, as the provider registry picks the remote it asks the host about.
    const ordered = [
      ...remotes.filter((remote) => remote.name === "origin"),
      ...remotes.filter((remote) => remote.name !== "origin"),
    ];
    for (const remote of ordered) {
      const provider = recognizeRemoteForVcs(remote.url, { kind: handle.kind, plugin: true });
      if (provider === null) continue;
      // Keyed by the host that serves it, which another host claiming the remote may not be.
      const canonicalKey =
        sourceControlDefinitions.find(provider.kind)?.repositoryKeyFromRemoteUrl?.(remote.url) ??
        sourceControlDefinitions.repositoryKeyFromRemote(remote.url);
      const segments = canonicalKey.split("/").slice(1).filter(Boolean);
      const repository = segments.join("/");
      if (repository === "") continue;
      return {
        canonicalKey,
        locator: { source: "git-remote", remoteName: remote.name, remoteUrl: remote.url },
        rootPath: handle.repository.rootPath,
        displayName: repository,
        provider: provider.kind,
        owner: segments[0]!,
        name: segments.at(-1)!,
      } satisfies RepositoryIdentity;
    }
    return null;
  });
});

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import type { SourceControlProviderKind } from "@t3tools/contracts";

import * as BuiltInDrivers from "../sourceControl/builtInDrivers.ts";
import type { PullRequestProviderApi } from "@t3tools/source-control-core/server/PullRequestProvider";
import { HostPluginDrivers } from "../plugins/HostPluginDrivers.ts";
import type { HostPluginDriverInstance } from "../plugins/ManifestSourceControlDriver.ts";
import { makePluginPullRequestProvider } from "../plugins/PluginPullRequestProvider.ts";
import { SourceControlProviderRegistry } from "../sourceControl/SourceControlProviderRegistry.ts";

export class PullRequestProviderRegistry extends Context.Service<
  PullRequestProviderRegistry,
  {
    readonly get: (kind: SourceControlProviderKind) => Effect.Effect<PullRequestProviderApi | null>;
    readonly loaded: () => ReadonlyArray<PullRequestProviderApi>;
    /**
     * Atelier fork: whether the host plugin of that kind opens change requests, and gives a hint
     * for writing their bodies. Undefined for a host T3 Code ships.
     */
    readonly hostPluginCreates?: (kind: SourceControlProviderKind) => HostPluginCreates | undefined;
  }
>()("t3/pullRequest/PullRequestProviderRegistry") {}

export interface HostPluginCreates {
  readonly creates: boolean;
  readonly authoringHint: boolean;
}

export function fromProviders(
  providers: ReadonlyArray<PullRequestProviderApi>,
): PullRequestProviderRegistry["Service"] {
  const byKind = new Map(providers.map((provider) => [provider.kind, provider]));
  return {
    get: (kind) => Effect.succeed(byKind.get(kind) ?? null),
    loaded: () => providers,
  };
}

/** @public */
export const make = Effect.gen(function* () {
  const drivers = yield* BuiltInDrivers.SourceControlDrivers;
  const builtIn = PullRequestProviderRegistry.of({
    get: Effect.fn("PullRequestProviderRegistry.get")((kind) =>
      drivers.get(kind).pipe(Effect.map((instance) => instance?.pullRequests ?? null)),
    ),
    loaded: () => drivers.loaded().flatMap((instance) => instance.pullRequests ?? []),
  });
  const hostPlugins = Option.getOrUndefined(yield* Effect.serviceOption(HostPluginDrivers));
  const sourceControl = Option.getOrUndefined(
    yield* Effect.serviceOption(SourceControlProviderRegistry),
  );
  if (hostPlugins === undefined || sourceControl === undefined) return builtIn;
  // Atelier fork: a host plugin whose commands turn on an action, a list, or listing checks or
  // comments serves them here.
  // Plugins come and go while the server runs, so each lookup asks for the current one.
  const built = new WeakMap<HostPluginDriverInstance, PullRequestProviderApi>();
  const pluginProvider = (kind: SourceControlProviderKind) => {
    const entry = hostPlugins.entries().find((candidate) => candidate.kind === kind);
    const instance = entry?.instance;
    if (
      entry === undefined ||
      instance == null ||
      (instance.actions.length === 0 &&
        instance.listChangeRequests === null &&
        instance.findByNumber === null &&
        instance.listChecks === null &&
        instance.listComments === null)
    )
      return null;
    const held = built.get(instance);
    if (held !== undefined) return held;
    const provider = makePluginPullRequestProvider({
      kind,
      label: entry.data.label,
      instance,
      resolveContext: (cwd, options) =>
        sourceControl.resolveHandle({ cwd, refresh: options?.refresh ?? true }).pipe(
          Effect.map((handle) => (handle.provider.kind === kind ? handle.context : null)),
          Effect.orElseSucceed(() => null),
        ),
      // A later check may report another account without building a new driver.
      account: () =>
        hostPlugins.entries().find((candidate) => candidate.kind === kind)?.account ?? null,
    });
    built.set(instance, provider);
    return provider;
  };
  return PullRequestProviderRegistry.of({
    get: Effect.fn("PullRequestProviderRegistry.get")((kind) =>
      drivers
        .get(kind)
        .pipe(Effect.map((instance) => instance?.pullRequests ?? pluginProvider(kind))),
    ),
    // The plugin providers asked for so far follow the built-in ones.
    loaded: () => [
      ...builtIn.loaded(),
      ...hostPlugins
        .entries()
        .flatMap((entry) => (entry.instance === null ? [] : (built.get(entry.instance) ?? []))),
    ],
    hostPluginCreates: (kind) => {
      const entry = hostPlugins.entries().find((candidate) => candidate.kind === kind);
      if (entry === undefined) return undefined;
      const creates = entry.instance !== null && entry.commands.includes("createChangeRequest");
      return { creates, authoringHint: creates && entry.authoringHint !== null };
    },
  });
});

export const layer = Layer.effect(PullRequestProviderRegistry, make).pipe(
  Layer.provide(BuiltInDrivers.layer),
);

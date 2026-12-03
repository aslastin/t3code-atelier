import type { HostPluginDefinitionData, SourceControlProviderKind } from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Scope from "effect/Scope";
import type * as Stream from "effect/Stream";

import type { HostPluginDriverInstance } from "./ManifestSourceControlDriver.ts";

export interface HostPluginEntry {
  readonly kind: SourceControlProviderKind;
  /** What clients get: the manifest without its commands, with its icons read in. */
  readonly data: HostPluginDefinitionData;
  /** The text of `body.authoringHint`, for the model that writes change request bodies. */
  readonly authoringHint: string | null;
  /** The commands the manifest has, which say what the host can do. */
  readonly commands: ReadonlyArray<string>;
  /** Null until the plugin's check passes. */
  readonly instance: HostPluginDriverInstance | null;
  /** The account `check` said its tools are signed in as. */
  readonly account: string | null;
}

/** Atelier fork: the hosts enabled host plugins add, for the source control registries. */
export class HostPluginDrivers extends Context.Service<
  HostPluginDrivers,
  {
    /** Every enabled host plugin with a valid manifest, checked or not. */
    readonly entries: () => ReadonlyArray<HostPluginEntry>;
    /** Waits for the checks the server started with, so a first lookup finds the drivers. */
    readonly ready: Effect.Effect<void>;
    /** Emits after a plugin is checked, imported, turned on or off, or removed. */
    readonly changes: Stream.Stream<void>;
    /** `changes` from this moment on, for a reader that must not miss one while it sets up. */
    readonly subscribeChanges: Effect.Effect<Stream.Stream<void>, never, Scope.Scope>;
  }
>()("t3/plugins/HostPluginDrivers") {}

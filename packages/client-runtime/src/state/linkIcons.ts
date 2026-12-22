import { WS_METHODS } from "@t3tools/contracts";
import type { Atom } from "effect/reactivity";

import type { EnvironmentRegistry } from "../connection/registry.ts";
import { createAtomCommandScheduler, createEnvironmentRpcCommand } from "./runtime.ts";

// Atelier fork: the user's own link icons, kept by each environment's server.

export function createLinkIconEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const scheduler = createAtomCommandScheduler();
  // Serial per environment, so a save and a delete land in the order the user made them.
  const concurrency = {
    mode: "serial",
    key: ({ environmentId }: { readonly environmentId: string }) => environmentId,
  } as const;
  return {
    save: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:link-icons:save",
      tag: WS_METHODS.linkIconsSave,
      scheduler,
      concurrency,
    }),
    remove: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:link-icons:remove",
      tag: WS_METHODS.linkIconsRemove,
      scheduler,
      concurrency,
    }),
    importRules: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:link-icons:import",
      tag: WS_METHODS.linkIconsImport,
      scheduler,
      concurrency,
    }),
    exportRules: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:link-icons:export",
      tag: WS_METHODS.linkIconsExport,
      scheduler,
      concurrency,
    }),
  };
}

import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import {
  EnvironmentId,
  isProviderAvailable,
  managedCapabilityDenial,
  type ManagedPolicySummary,
  type ProviderInstanceConfig,
  ProviderDriverKind,
  ProviderInstanceId,
  resolveProjectProviderInstanceEnabled,
  type ServerProvider,
  type ServerSettings,
} from "@t3tools/contracts";

import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import { getOnboardingProviderState } from "./providerReadiness.logic";

type ComputerSettings = Pick<ServerSettings, "providerInstances" | "projectSettingsOverrides">;

// Ready agents first, then ones that need a sign-in or a look. Never ranked by vendor.
const FOUND_ORDER = { ready: 0, signIn: 1, attention: 2 } as const;
type FoundState = keyof typeof FOUND_ORDER;

const isFoundState = (state: string): state is FoundState => state in FOUND_ORDER;

const ACP_REGISTRY_DRIVER = ProviderDriverKind.make("acpRegistry");
// Dev servers register this free agent (see ProviderInstanceRegistryHydration.ts). It is always
// ready, so it would tell a new machine it is set up; it waits under More agents instead.
const DEV_REPLAY_INSTANCE_ID = ProviderInstanceId.make("devReplay");

/**
 * An agent's state for new threads on this computer. The server also lists agents that only some
 * projects turn on, lists an agent it could not load as off, which Turn on cannot fix, and can pass
 * a CLI whose version it knows is broken.
 */
export function welcomeAgentState(
  provider: ServerProvider,
  settings: ComputerSettings | null | undefined,
) {
  if (!isProviderAvailable(provider)) return "attention";
  if (settings && !resolveProjectProviderInstanceEnabled(settings, null, provider.instanceId)) {
    return "disabled";
  }
  const state = getOnboardingProviderState(provider);
  if (state === "ready" && provider.compatibilityAdvisory?.status === "broken") return "attention";
  // An ACP agent that is not prepared reports the same fields as one still being checked.
  return state === "checking" && provider.driver === ACP_REGISTRY_DRIVER ? "attention" : state;
}

/** Claude Code, Codex, and Antigravity head the Welcome page in this order, whatever their state. */
const FIRST_CLASS_AGENT_DRIVERS = ["claudeAgent", "codex", "antigravity"] as const;
export type FirstClassAgentDriver = (typeof FIRST_CLASS_AGENT_DRIVERS)[number];
export const isFirstClassAgentDriver = (driver: string): driver is FirstClassAgentDriver =>
  (FIRST_CLASS_AGENT_DRIVERS as ReadonlyArray<string>).includes(driver);

const firstClassAgents = (allowed: ReadonlyArray<ServerProvider>) =>
  FIRST_CLASS_AGENT_DRIVERS.flatMap((driver) => {
    const pick =
      allowed.find((provider) => provider.instanceId === driver && provider.driver === driver) ??
      allowed.find((provider) => provider.driver === driver);
    return pick === undefined ? [] : [pick];
  });

/**
 * Whether the Welcome page guides this instance's setup. It guides only the first-class rows, so
 * a second account of the same agent, such as `codex-work`, is set up in Settings instead.
 */
export const welcomeGuidesInstance = (
  allowed: ReadonlyArray<ServerProvider>,
  instanceId: ProviderInstanceId,
) => firstClassAgents(allowed).some((provider) => provider.instanceId === instanceId);

/**
 * Splits allowed providers into first-class agents (each driver's default instance, else its
 * first), other agents already on the computer, and agents to add. Other groups sort by state,
 * then name. Agents still being checked go with the ones to add, so a slow check drops none.
 * `readyCount` leaves out the dev-only replay agent, which goes with the ones to add.
 */
export function groupWelcomeAgents(
  providers: ReadonlyArray<ServerProvider> | null | undefined,
  settings: ComputerSettings | null | undefined,
  nameOf: (provider: ServerProvider) => string,
  isAllowed: (provider: ServerProvider) => boolean,
) {
  const found: Array<{ readonly provider: ServerProvider; readonly state: FoundState }> = [];
  const available: ServerProvider[] = [];
  const allowed = (providers ?? []).filter(isAllowed);
  const firstClass = firstClassAgents(allowed);
  let checking = providers == null;
  let readyCount = 0;
  for (const provider of allowed) {
    const state = welcomeAgentState(provider, settings);
    const devReplay = provider.instanceId === DEV_REPLAY_INSTANCE_ID;
    if (state === "ready" && !devReplay) readyCount += 1;
    if (state === "checking") checking = true;
    if (firstClass.includes(provider)) continue;
    if (isFoundState(state) && !devReplay) found.push({ provider, state });
    else available.push(provider);
  }
  const byName = (a: ServerProvider, b: ServerProvider) => nameOf(a).localeCompare(nameOf(b));
  found.sort(
    (a, b) => FOUND_ORDER[a.state] - FOUND_ORDER[b.state] || byName(a.provider, b.provider),
  );
  available.sort(byName);
  return {
    checking,
    readyCount,
    firstClass,
    found: found.map((entry) => entry.provider),
    available,
  };
}

/** Older settings can also keep `enabled: false` inside `config`, which still turns the agent off. */
export function turnedOnInstance(instance: ProviderInstanceConfig): ProviderInstanceConfig {
  const { config } = instance;
  const configOff =
    typeof config === "object" &&
    config !== null &&
    "enabled" in config &&
    config.enabled === false;
  return {
    ...instance,
    enabled: true,
    ...(configOff ? { config: { ...config, enabled: true } } : {}),
  };
}

/** A CLI the server knows is too old or otherwise broken for T3 Code; Settings updates it. */
export function isBrokenVersion(provider: ServerProvider) {
  return provider.installed && provider.compatibilityAdvisory?.status === "broken";
}

const decodeEnvironmentId = Schema.decodeUnknownOption(EnvironmentId);
const IMPORT_SHORTCUT_HASH = "projects:";
const AGENTS_SHORTCUT_HASH = "agents:";

/**
 * What a `/welcome` address asks for. `?environmentId=` names a computer to set up. A
 * `#projects:<id>` import shortcut reads history as the page opens, so the computer it names
 * wins: the page must not read another computer's history for it. An `#agents:<id>` shortcut,
 * such as a chat banner's Set up, names the computer whose agents it opens.
 */
export function welcomeRequest(input: {
  readonly hash: string;
  readonly searchEnvironmentId: EnvironmentId | undefined;
}): {
  readonly importShortcut: boolean;
  readonly resumeAgents: boolean;
  readonly requested: EnvironmentId | undefined;
} {
  const importShortcut = input.hash.startsWith(IMPORT_SHORTCUT_HASH);
  const resumeAgents = input.hash.startsWith(AGENTS_SHORTCUT_HASH);
  const named = (prefix: string) =>
    Option.getOrUndefined(decodeEnvironmentId(input.hash.slice(prefix.length)));
  return {
    importShortcut,
    resumeAgents,
    requested: importShortcut
      ? named(IMPORT_SHORTCUT_HASH)
      : resumeAgents
        ? named(AGENTS_SHORTCUT_HASH)
        : input.searchEnvironmentId,
  };
}

/**
 * The computer `/welcome` sets up, or undefined while that is not known yet. Another computer
 * than the primary one is used once connected and waited for during its first connection; an
 * unknown, turned off, or failing one falls back to the primary computer. After a fallback the
 * page stays there until a computer is picked, so a reconnect cannot unmount an import.
 */
export function resolveWelcomeEnvironmentId(input: {
  readonly requested: EnvironmentId | undefined;
  readonly primary: EnvironmentId | null;
  readonly catalogReady: boolean;
  readonly phaseOf: (environmentId: EnvironmentId) => EnvironmentConnectionPhase | undefined;
  readonly fellBack: boolean;
  /** A project import shortcut names its computer; no other computer stands in for it. */
  readonly importShortcut?: boolean;
}): EnvironmentId | null | undefined {
  const { requested, primary, catalogReady } = input;
  if (input.importShortcut) {
    // Trust the id only once the catalog has it.
    if (!catalogReady && (requested !== undefined || primary === null)) return undefined;
    return requested !== undefined && input.phaseOf(requested) !== undefined ? requested : null;
  }
  if (requested !== undefined && requested !== primary && !input.fellBack) {
    if (!catalogReady) return undefined;
    const phase = input.phaseOf(requested);
    if (phase === "connected") return requested;
    if (phase === "connecting") return undefined;
  }
  if (primary === null && !catalogReady) return undefined;
  return primary;
}

/**
 * The phone joins by signing in to T3 Connect, which shares the primary computer. Another
 * computer, a build without T3 Connect, or a policy that turns it off gets no Phone section.
 */
export function welcomeOffersPhone(input: {
  readonly isPrimary: boolean;
  readonly cloud: boolean;
  // Relay read and write access, which sharing this computer through T3 Connect needs.
  readonly canShare: boolean;
  readonly policy: ManagedPolicySummary | undefined;
}) {
  return (
    input.isPrimary &&
    input.cloud &&
    input.canShare &&
    managedCapabilityDenial(input.policy, "remoteClients") === undefined &&
    managedCapabilityDenial(input.policy, "connect") === undefined
  );
}

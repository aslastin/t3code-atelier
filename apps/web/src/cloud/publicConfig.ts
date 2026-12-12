import {
  clerkFrontendApiHostnameFromPublishableKey,
  relayClerkTokenOptions,
} from "@t3tools/shared/relayAuth";
import { normalizeSecureRelayUrl } from "@t3tools/shared/relayUrl";
import * as Schema from "effect/Schema";

import { isHostedStaticApp } from "../hostedPairing";

export class CloudPublicConfigMissingError extends Schema.TaggedError<CloudPublicConfigMissingError>()(
  "CloudPublicConfigMissingError",
  {
    key: Schema.Literal("T3CODE_CLERK_JWT_TEMPLATE"),
  },
) {
  override get message(): string {
    return `${this.key} is not configured.`;
  }
}

export interface CloudPublicConfig {
  readonly clerkPublishableKey: string | null;
  readonly clerkJwtTemplate: string | null;
  readonly relayUrl: string | null;
  readonly relayTracing: {
    readonly tracesUrl: string | null;
    readonly tracesDataset: string | null;
    readonly tracesToken: string | null;
  };
}

export function trimNonEmpty(value: string | undefined): string | null {
  return value?.trim() || null;
}

function normalizeSecureUrl(value: string): string | null {
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
}

function resolveConnectConfig() {
  const clerkPublishableKey = trimNonEmpty(import.meta.env.VITE_CLERK_PUBLISHABLE_KEY);
  const clerkJwtTemplate = trimNonEmpty(import.meta.env.VITE_CLERK_JWT_TEMPLATE);
  const relayUrl = trimNonEmpty(import.meta.env.VITE_T3CODE_RELAY_URL);

  // Keep each deployment's Clerk identity and relay together, even with a partial override.
  if (!clerkPublishableKey && !clerkJwtTemplate && !relayUrl && typeof window !== "undefined") {
    const bundled = window.desktopBridge?.connectConfig;
    if (bundled) return bundled;
  }
  return { clerkPublishableKey, clerkJwtTemplate, relayUrl };
}

export function resolveCloudPublicConfig(): CloudPublicConfig {
  const { clerkPublishableKey, clerkJwtTemplate, relayUrl } = resolveConnectConfig();
  return {
    clerkPublishableKey,
    clerkJwtTemplate,
    relayUrl: normalizeSecureRelayUrl(relayUrl ?? ""),
    relayTracing: {
      tracesUrl: normalizeSecureUrl(
        (import.meta.env.VITE_RELAY_OTLP_TRACES_URL as string | undefined) ?? "",
      ),
      tracesDataset: trimNonEmpty(
        import.meta.env.VITE_RELAY_OTLP_TRACES_DATASET as string | undefined,
      ),
      tracesToken: trimNonEmpty(import.meta.env.VITE_RELAY_OTLP_TRACES_TOKEN as string | undefined),
    },
  };
}

let desktopRelayTelemetry: boolean | null = null;
let serverRelayTelemetry: boolean | null = null;
let pendingDesktopRelayTelemetry: Promise<boolean> | undefined;
const serverRelayTelemetryListeners = new Set<() => void>();

export function setServerRelayTelemetry(allowed: boolean | null): void {
  if (serverRelayTelemetry === allowed) return;
  serverRelayTelemetry = allowed;
  for (const notify of serverRelayTelemetryListeners) notify();
}

/** The desktop shell's policy. A browser has no shell: only its server decides there. */
export function desktopRelayTelemetryAllowed(): boolean | null {
  if (typeof window === "undefined" || !window.desktopBridge) return true;
  desktopRelayTelemetry ??= window.desktopBridge.getRelayTelemetryEnabled();
  return desktopRelayTelemetry;
}

export function relayTelemetryEnabled(): boolean | null {
  if (typeof window === "undefined" || window.desktopBridge) return desktopRelayTelemetryAllowed();
  return serverRelayTelemetry ?? (isHostedStaticApp() ? true : null);
}

export function subscribeDesktopRelayTelemetry(notify: () => void) {
  const bridge = typeof window !== "undefined" ? window.desktopBridge : undefined;
  if (
    !bridge?.waitForRelayTelemetryEnabled ||
    desktopRelayTelemetry !== null ||
    !relayTracingDestination()
  ) {
    return () => {};
  }
  let subscribed = true;
  const finish = (enabled: boolean) => {
    desktopRelayTelemetry ??= enabled === true;
    if (subscribed) notify();
  };
  pendingDesktopRelayTelemetry ??= bridge.waitForRelayTelemetryEnabled();
  void pendingDesktopRelayTelemetry.then(finish, () => finish(false));
  return () => {
    subscribed = false;
  };
}

export function subscribeRelayTelemetryEnabled(notify: () => void) {
  if (typeof window !== "undefined" && window.desktopBridge) {
    return subscribeDesktopRelayTelemetry(notify);
  }
  // A browser follows its server, whose answer changes with the session's config.
  serverRelayTelemetryListeners.add(notify);
  return () => {
    serverRelayTelemetryListeners.delete(notify);
  };
}

export function resolveRelayTracingConfig() {
  // The relay exporter is created during module initialization, so this must be synchronous.
  if (relayTelemetryEnabled() === false) {
    return null;
  }
  return relayTracingDestination();
}

export function relayTracingDestination() {
  const { relayTracing } = resolveCloudPublicConfig();
  return relayTracing.tracesUrl && relayTracing.tracesDataset && relayTracing.tracesToken
    ? {
        tracesUrl: relayTracing.tracesUrl,
        tracesDataset: relayTracing.tracesDataset,
        tracesToken: relayTracing.tracesToken,
      }
    : null;
}

export function hasCloudPublicConfig(config = resolveCloudPublicConfig()): boolean {
  if (!config.clerkPublishableKey || !config.clerkJwtTemplate || !config.relayUrl) {
    return false;
  }

  // Electron has its own auth runtime; development keys also support private browser origins.
  if (
    typeof window === "undefined" ||
    window.desktopBridge !== undefined ||
    !config.clerkPublishableKey.startsWith("pk_live_")
  ) {
    return true;
  }

  try {
    // Custom Frontend API hosts use clerk.<production domain>.
    const domain = clerkFrontendApiHostnameFromPublishableKey(config.clerkPublishableKey).replace(
      /^clerk\./u,
      "",
    );
    const { hostname, protocol, port } = window.location;
    return (
      protocol === "https:" &&
      port === "" &&
      (hostname === domain || hostname.endsWith(`.${domain}`))
    );
  } catch {
    return false;
  }
}

export function resolveRelayClerkTokenOptions() {
  const { clerkJwtTemplate } = resolveCloudPublicConfig();
  if (!clerkJwtTemplate) {
    throw new CloudPublicConfigMissingError({ key: "T3CODE_CLERK_JWT_TEMPLATE" });
  }
  return relayClerkTokenOptions(clerkJwtTemplate);
}

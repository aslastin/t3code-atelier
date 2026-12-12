import * as Effect from "effect/Effect";
import { bindExporter, ExportChannel, switchingTracer } from "@t3tools/shared/telemetryConsent";
import type { ServerObservability } from "@t3tools/contracts";
import {
  relayTelemetryEnabled,
  relayTracingDestination,
  subscribeRelayTelemetryEnabled,
} from "../cloud/publicConfig";
import * as Layer from "effect/Layer";
import { HttpClient, HttpClientRequest } from "effect/http";
import { OtlpExporter, OtlpSerialization } from "effect/observability";

import { resolvePrimaryEnvironmentHttpUrl } from "../environments/primary";
import { releaseChannelOf, releaseResourceAttributes } from "@t3tools/shared/releaseResource";
import { makeBrowserTraceExporter } from "./browserTraceExporter";
import * as ClientTracer from "./clientTracer";
import * as PrimaryEnvironmentHttpLayer from "../environments/primary/httpLayer";
import { isElectron } from "../env";
import { APP_VERSION } from "~/branding";

const DEFAULT_EXPORT_INTERVAL_MS = 1_000;
interface NavigatorUserAgentData {
  readonly platform: string;
  readonly mobile: boolean;
  readonly brands: ReadonlyArray<{ readonly brand: string; readonly version: string }>;
}

/**
 * The `browser.*` and `user_agent.original` attributes the OpenTelemetry browser
 * resource detector reports. `userAgentData` exists only in Chromium, which
 * includes the desktop app.
 */
const browserResourceAttributes = (): Record<string, unknown> => {
  if (typeof navigator === "undefined") return {};
  const userAgentData = (navigator as Navigator & { userAgentData?: NavigatorUserAgentData })
    .userAgentData;
  return {
    "user_agent.original": navigator.userAgent,
    "browser.language": navigator.language,
    ...(userAgentData && {
      "browser.platform": userAgentData.platform,
      "browser.mobile": userAgentData.mobile,
      "browser.brands": userAgentData.brands.map(({ brand, version }) => `${brand} ${version}`),
    }),
  };
};

// PR previews can't mark themselves in APP_VERSION without breaking the version-skew check against the server.
const RELEASE_CHANNEL =
  import.meta.env.DEV || import.meta.env.VITE_RELEASE_CHANNEL === "dev"
    ? "dev"
    : import.meta.env.VITE_RELEASE_CHANNEL === "preview"
      ? "preview"
      : releaseChannelOf(APP_VERSION);
const CLIENT_TRACING_RESOURCE = {
  serviceName: "t3code-web",
  attributes: {
    "service.namespace": "t3code",
    "service.instance.id": ClientTracer.serviceInstanceId,
    ...releaseResourceAttributes(RELEASE_CHANNEL),
    "service.runtime": "t3-web",
    "t3code.client.surface": isElectron ? "desktop" : "web",
    "service.version": APP_VERSION,
    ...browserResourceAttributes(),
  },
} as const;

const layerDelegateRuntime = Layer.mergeAll(
  PrimaryEnvironmentHttpLayer.layer,
  OtlpExporter.layerFlusher,
  OtlpSerialization.layerJson,
  Layer.succeed(HttpClient.TracerDisabledWhen, () => true),
);

const traces = new ExportChannel();
export const connect = new ExportChannel();
let stopWaitingForDesktop: (() => void) | undefined;

type BrowserTraceUploadPolicy = NonNullable<ServerObservability["browserTraceUpload"]>;

// The policy's atoms import the connection runtime, which builds this module's layer, so the
// app shell hands the policy over instead of this module reading it.
let uploadPolicy: BrowserTraceUploadPolicy | null = null;
const uploadPolicyListeners = new Set<(policy: BrowserTraceUploadPolicy | null) => void>();

/** How the browser may upload its traces; null holds them back. */
export function setBrowserTraceUploadPolicy(policy: BrowserTraceUploadPolicy | null) {
  uploadPolicy = policy;
  for (const notify of uploadPolicyListeners) notify(policy);
}

export function configureClientTracing(state?: ServerObservability) {
  stopWaitingForDesktop?.();
  stopWaitingForDesktop = undefined;
  const status = state?.telemetry;
  const forward = status?.otlp === "on" && state?.otlpTracesEnabled;
  traces.set(
    status && (state?.localTracingEnabled || forward)
      ? resolvePrimaryEnvironmentHttpUrl("/api/observability/v1/traces")
      : undefined,
    forward ? (status.revisions?.otlp ?? 0) : undefined,
  );
  const url =
    (status?.rendererConnect ?? status?.connect) === "on"
      ? relayTracingDestination()?.tracesUrl
      : undefined;
  if (!url) {
    connect.set(undefined);
    return;
  }
  const refreshConnect = () =>
    connect.set(relayTelemetryEnabled() === true ? url : undefined, status?.revisions?.connect);
  refreshConnect();
  stopWaitingForDesktop = subscribeRelayTelemetryEnabled(refreshConnect);
}

// Uploads a hidden page stored are sent by the next page load. They stay with the consent
// period that recorded them: a later period would forward them under its own revision.
const periodStorage = (period: string): Pick<Storage, "getItem" | "setItem" | "removeItem"> => ({
  getItem: (key) => window.sessionStorage.getItem(`${key}:${period}`),
  setItem: (key, value) => window.sessionStorage.setItem(`${key}:${period}`, value),
  removeItem: (key) => window.sessionStorage.removeItem(`${key}:${period}`),
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const read = yield* bindExporter(traces, (url, revision) =>
      Effect.gen(function* () {
        const period = revision === undefined ? "local" : String(revision);
        // The server forwards only the spans that name its current consent revision.
        const client = (yield* HttpClient.HttpClient).pipe(
          HttpClient.mapRequest(HttpClientRequest.setHeader("x-t3-telemetry-revision", period)),
        );
        return yield* makeBrowserTraceExporter({
          url,
          exportIntervalMs: DEFAULT_EXPORT_INTERVAL_MS,
          subscribe: (update) => {
            update(uploadPolicy);
            uploadPolicyListeners.add(update);
            return () => uploadPolicyListeners.delete(update);
          },
          subscribePageHidden: (update) => {
            const hide = () => update(true);
            const show = () => update(false);
            window.addEventListener("pagehide", hide);
            window.addEventListener("pageshow", show);
            return () => {
              window.removeEventListener("pagehide", hide);
              window.removeEventListener("pageshow", show);
            };
          },
          storage: periodStorage(period),
          resource: CLIENT_TRACING_RESOURCE,
        }).pipe(Effect.provideService(HttpClient.HttpClient, client));
      }),
    );
    ClientTracer.setDelegate(switchingTracer(read));
    yield* Effect.addFinalizer(() => Effect.sync(() => ClientTracer.setDelegate(null)));
  }),
).pipe(Layer.provide(layerDelegateRuntime));

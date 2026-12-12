import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";

it.effect("names what blocks T3 telemetry and keeps endpoint credentials from clients", () =>
  Effect.gen(function* () {
    const base = yield* ServerConfig.ServerConfig;
    const env: Record<string, string | undefined> = {};
    const tracesUrl = "https://user:otlp-password@collector.example/v1/traces?api_key=otlp-key";
    const { telemetry } = ServerConfig.make(
      base,
      {
        telemetry: { enabled: true, analytics: true, connect: true, otlp: true },
        otlpTracesUrl: tracesUrl,
      },
      env,
    );
    telemetry.setManaged(false);
    const status = () => {
      telemetry.refresh();
      const { analytics, t3DisabledBy } = telemetry.describe().telemetry;
      return [analytics, t3DisabledBy, telemetry.describe().relayTracingAllowed];
    };

    assert.deepEqual(status(), ["on", undefined, true]);
    env.CI = "true";
    assert.deepEqual(status(), ["environment", "CI", false]);
    env.T3CODE_TELEMETRY_ENABLED = "true";
    assert.deepEqual(status(), ["on", undefined, true]);
    env.DO_NOT_TRACK = "1";
    assert.deepEqual(status(), ["environment", "DO_NOT_TRACK", false]);
    delete env.DO_NOT_TRACK;
    env.T3CODE_TELEMETRY_ENABLED = "false";
    assert.deepEqual(status(), ["environment", "T3CODE_TELEMETRY_ENABLED", false]);

    assert.equal(telemetry.describe().otlpTracesUrl, tracesUrl);
    const shown = JSON.stringify(telemetry.describeForClient(true));
    assert.notInclude(shown, "otlp-password");
    assert.notInclude(shown, "otlp-key");

    // A collector needs every span; without one the browser samples as the server does.
    const upload = () => telemetry.describeForClient(true).browserTraceUpload;
    assert.deepEqual(upload(), { gzip: true, sampleRoutineSpans: false });
    telemetry.update({ telemetry: { enabled: true, analytics: true, connect: true, otlp: true } });
    assert.deepEqual(upload(), { gzip: true, sampleRoutineSpans: true });
    assert.isFalse(telemetry.describeForClient(false).browserTraceUpload.sampleRoutineSpans);
  }).pipe(
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "t3-telemetry-control-" }).pipe(
        Layer.provide(NodeServices.layer),
      ),
    ),
  ),
);

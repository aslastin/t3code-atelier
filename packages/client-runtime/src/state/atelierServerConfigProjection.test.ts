import {
  DEFAULT_SERVER_SETTINGS,
  diffServerSettingsWire,
  type ServerConfig,
  type ServerConfigStreamEvent,
} from "@t3tools/contracts";
import * as Option from "effect/Option";
import { describe, expect, it } from "vite-plus/test";

import { applyServerConfigProjection } from "./serverConfigProjection.ts";

describe("applyServerConfigProjection telemetry status", () => {
  it("takes the observability that rides on a settings patch", () => {
    const observability = (otlp: "on" | "off") =>
      ({
        logsDirectoryPath: "/logs",
        telemetry: { otlp },
      }) as unknown as ServerConfig["observability"];
    const current = Option.some({
      config: {
        settings: DEFAULT_SERVER_SETTINGS,
        observability: observability("on"),
      } as unknown as ServerConfig,
      latestEvent: {} as ServerConfigStreamEvent,
      source: "live" as const,
    });
    const nextSettings = { ...DEFAULT_SERVER_SETTINGS, defaultAutoPull: true };

    const patched = Option.getOrThrow(
      applyServerConfigProjection(current, {
        version: 1,
        type: "settingsPatched",
        payload: {
          ...diffServerSettingsWire(DEFAULT_SERVER_SETTINGS, nextSettings),
          observability: observability("off"),
        },
      }),
    );
    expect(patched.config.settings).toEqual(nextSettings);
    expect(patched.config.observability).toEqual(observability("off"));

    const unchanged = Option.getOrThrow(
      applyServerConfigProjection(Option.some(patched), {
        version: 1,
        type: "settingsPatched",
        payload: diffServerSettingsWire(nextSettings, nextSettings),
      }),
    );
    expect(unchanged.config.observability).toBe(patched.config.observability);
  });
});

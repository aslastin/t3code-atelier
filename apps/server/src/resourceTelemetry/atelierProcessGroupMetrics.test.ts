import { assert, it } from "@effect/vitest";
import type { ResourceTelemetryProcess, ResourceTelemetrySnapshot } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Metric from "effect/Metric";
import * as TestClock from "effect/testing/TestClock";

import { ExportChannel } from "@t3tools/shared/telemetryConsent";
import * as ServerConfig from "../config.ts";
import * as ProcessGroupMetrics from "./ProcessGroupMetrics.ts";
import * as ResourceTelemetry from "./ResourceTelemetry.ts";

const process = (
  pid: number,
  ppid: number,
  name: string,
  category: ResourceTelemetryProcess["category"] = "server-child",
) =>
  ({
    identity: { pid, startTimeMs: 1 },
    ppid,
    name,
    command: name,
    category,
    residentBytes: pid * 1_000,
    cpuPercent: pid,
  }) as ResourceTelemetryProcess;

it.effect("forgets retired process groups when the metrics destination changes", () =>
  Effect.gen(function* () {
    const metrics = new ExportChannel();
    metrics.set("http://localhost:4318/v1/metrics");
    const processes = [process(10, 1, "node", "server"), process(11, 10, "claude")];
    const registry: Metric.MetricRegistry = new Map();
    const groups = Metric.snapshot.pipe(
      Effect.map((series) =>
        series.filter((s) => s.id === "t3_process_group_count").map((s) => s.attributes?.group),
      ),
    );
    const telemetry = {
      refresh: Effect.sync(() => ({ processes }) as unknown as ResourceTelemetrySnapshot),
    } as unknown as ResourceTelemetry.ResourceTelemetry["Service"];
    yield* Effect.gen(function* () {
      yield* Layer.build(
        ProcessGroupMetrics.layer.pipe(
          Layer.provide(Layer.succeed(ResourceTelemetry.ResourceTelemetry, telemetry)),
          Layer.provide(
            ServerConfig.layer({ telemetry: { metrics } } as ServerConfig.ServerConfig["Service"]),
          ),
        ),
      );
      yield* TestClock.adjust("1 minute");
      assert.include(yield* groups, "claude");
      metrics.set();
      processes.pop();
      metrics.set("http://new/v1/metrics");
      registry.clear();
      yield* TestClock.adjust("1 minute");
      assert.deepEqual(yield* groups, ["server"]);
    }).pipe(Effect.scoped, Effect.provideService(Metric.MetricRegistry, registry));
  }),
);

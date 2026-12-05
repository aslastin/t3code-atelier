import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { PLUGIN_PROTOCOL, VcsPluginManifest } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Tracer from "effect/Tracer";
import { ChildProcessSpawner } from "effect/process";

import * as VcsProcess from "../vcs/VcsProcess.ts";
import { makePluginCommandRunner } from "./pluginCommandRunner.ts";

const manifest = Schema.decodeSync(VcsPluginManifest)({
  protocol: PLUGIN_PROTOCOL,
  kind: "vcs",
  id: "kite",
  label: "Kite",
  check: ["kite", "check"],
  detect: { markers: [".kite"] },
  commands: { status: ["kite", "status", "--json"] },
});

it.effect("names the plugin and its manifest command on the command's span", () =>
  Effect.gen(function* () {
    const spans: Array<Tracer.NativeSpan> = [];
    const tracer = Tracer.make({
      span: (options) => {
        const span = new Tracer.NativeSpan(options);
        spans.push(span);
        return span;
      },
    });
    const runner = yield* makePluginCommandRunner({
      directory: "/private/plugins/kite",
      manifest,
      reportError: () => Effect.void,
    }).pipe(
      Effect.provideService(
        VcsProcess.VcsProcess,
        VcsProcess.VcsProcess.of({
          run: () =>
            Effect.succeed({
              exitCode: ChildProcessSpawner.ExitCode(0),
              stdout: "{}",
              stderr: "",
              stdoutTruncated: false,
              stderrTruncated: false,
            }),
        }),
      ),
    );

    yield* runner.run("status", { cwd: "/private/repo" }).pipe(Effect.withTracer(tracer));

    const span = spans.find((candidate) => candidate.name === "pluginCommandRunner.run");
    expect(Object.fromEntries(span?.attributes ?? [])).toEqual({
      "plugin.id": "kite",
      "plugin.command": "status",
    });
  }).pipe(Effect.provide(NodeServices.layer)),
);

import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { HostPluginManifest, PLUGIN_PROTOCOL, VcsPluginManifest } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Tracer from "effect/Tracer";
import { ChildProcessSpawner } from "effect/process";

import * as ProcessRunner from "../processRunner.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import { makePluginCommandRunner } from "./pluginCommandRunner.ts";

const manifest = Schema.decodeSync(VcsPluginManifest)({
  protocol: PLUGIN_PROTOCOL,
  kind: "vcs",
  id: "kite",
  label: "Kite",
  check: ["kite", "check"],
  detect: { markers: [".kite"] },
  commands: { status: ["kite", "status", "--json"], listRemotes: ["kite", "remotes"] },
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

const hostManifest = Schema.decodeSync(HostPluginManifest)({
  protocol: PLUGIN_PROTOCOL,
  kind: "host",
  id: "perch",
  label: "Perch",
  check: ["perch", "check"],
  vcs: ["kite"],
  remotes: { match: "^kite://(?<repository>[^/]+)$" },
  webUrl: "https://perch.example/{repository}",
  changeRequestUrl: "https://perch.example/{repository}/review/{number}",
  commands: { listChangeRequests: ["perch", "find"] },
});

it.effect(
  "starts a host plugin's lookup and its remotes while a VCS plugin's commands fill its slots",
  () =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>();
      const starts = yield* Queue.unbounded<string>();
      const vcsProcess = yield* VcsProcess.make.pipe(
        Effect.provideService(
          ProcessRunner.ProcessRunner,
          ProcessRunner.ProcessRunner.of({
            run: (input) =>
              Effect.gen(function* () {
                yield* Queue.offer(starts, `${input.command} ${input.args[0]}`);
                yield* Deferred.await(gate);
                return {
                  stdout: "{}",
                  stderr: "",
                  code: ChildProcessSpawner.ExitCode(0),
                  timedOut: false,
                  stdoutTruncated: false,
                  stderrTruncated: false,
                  stdoutInvalidUtf8: false,
                  stderrInvalidUtf8: false,
                };
              }),
          }),
        ),
      );
      const runnerFor = (pluginManifest: typeof manifest | typeof hostManifest) =>
        makePluginCommandRunner({
          directory: `/private/plugins/${pluginManifest.id}`,
          manifest: pluginManifest,
          reportError: () => Effect.void,
        }).pipe(Effect.provideService(VcsProcess.VcsProcess, vcsProcess));
      const kite = yield* runnerFor(manifest);
      const perch = yield* runnerFor(hostManifest);
      const fork = <A, E>(effect: Effect.Effect<A, E>) =>
        effect.pipe(Effect.forkChild({ startImmediately: true }));
      const takeStarts = (count: number) =>
        Effect.all(Array.from({ length: count }, () => Queue.take(starts)));

      const statuses = yield* Effect.forEach(Array.from({ length: 5 }), () =>
        fork(kite.run("status", { cwd: "/private/repo" })),
      );
      expect(yield* takeStarts(4)).toEqual(Array.from({ length: 4 }, () => "kite status"));
      // A lookup first reads the remotes, which do not wait behind the VCS's other commands.
      const remotes = yield* fork(kite.run("listRemotes", { cwd: "/private/repo" }));
      expect(yield* takeStarts(1)).toEqual(["kite remotes"]);
      const lookups = yield* Effect.forEach(Array.from({ length: 3 }), () =>
        fork(perch.run("listChangeRequests", { cwd: "/private/repo" })),
      );
      expect(yield* takeStarts(2)).toEqual(["perch find", "perch find"]);
      // The VCS plugin's fifth command and the host's third wait for their own plugin's slots.
      yield* Effect.yieldNow;
      expect(yield* Queue.size(starts)).toBe(0);

      yield* Deferred.succeed(gate, undefined);
      yield* Fiber.joinAll([...statuses, remotes, ...lookups]);
      expect((yield* takeStarts(2)).toSorted()).toEqual(["kite status", "perch find"]);
    }).pipe(Effect.provide(NodeServices.layer)),
);

// oxlint-disable t3code/no-mock-soup-in-tests -- Atelier fork: this case comes from the mock-based suite upstream removed; a port to Story tests is a follow-up.
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { ProjectId, ThreadId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import * as GitWorkflow from "../git/GitWorkflowService.ts";
import { layerNoTaskFolders } from "../orchestration-v2/ProviderTurnStartService.testkit.ts";
import { VcsPluginDrivers } from "../plugins/VcsPluginDrivers.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ServerSettings from "../serverSettings.ts";
import { layerThreadWorktreeRestore, ThreadWorktreeRestore } from "./restoreMissingWorktree.ts";

it.effect("recreates a missing project subfolder in a VCS plugin's checkout", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const base = yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-restore-" }));
    const worktreesDir = `${base}/worktrees`;
    const repository = `${base}/repo`;
    const checkout = `${worktreesDir}/project/feature`;
    // A plugin checkout: its marker, no `.git`, and the project's subfolder gone.
    for (const root of [repository, checkout])
      yield* fs.makeDirectory(`${root}/.kite`, { recursive: true });
    yield* fs.writeFileString(`${checkout}/.kite/HEAD`, "feature\n");
    yield* fs.writeFileString(`${repository}/.kite/HEAD`, "main\n");
    yield* fs.makeDirectory(`${repository}/my-project`);
    yield* Effect.gen(function* () {
      const { restore } = yield* ThreadWorktreeRestore;
      yield* restore({
        id: ThreadId.make("thread_plugin_subfolder"),
        projectId: ProjectId.make("project_plugin_subfolder"),
        worktreePath: `${checkout}/my-project`,
        branch: "feature",
      });
    }).pipe(
      Effect.provide(
        layerThreadWorktreeRestore.pipe(
          Layer.provide(
            Layer.mergeAll(
              layerNoTaskFolders,
              NodeCrypto.layer,
              Layer.mock(ServerConfig.ServerConfig)({
                baseDir: base,
                worktreesDir,
                stateDir: `${base}/state`,
              } as ServerConfig.ServerConfig["Service"]),
              ServerSettings.layerTest(),
              Layer.mock(GitWorkflow.GitWorkflowService)({}),
              Layer.mock(ProjectService.ProjectService)({
                getById: () =>
                  Effect.succeedSome({ workspaceRoot: `${repository}/my-project` } as never),
              }),
            ),
          ),
        ),
      ),
      // Kite is turned off: its marker is installed but not among the running plugins'.
      Effect.provideService(VcsPluginDrivers, {
        markers: () => [],
        installedMarkers: () => [".kite/HEAD"],
        available: () => [].map((marker) => ({ markers: [marker], worktrees: true })),
      } as unknown as VcsPluginDrivers["Service"]),
    );
    expect(yield* fs.exists(`${checkout}/my-project`)).toBe(true);
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
);

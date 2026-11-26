import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import {
  VcsDriverKind,
  type VcsStatusResult,
  type VcsDriverCapabilities,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";

import * as ServerConfig from "../config.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as GitManager from "./GitManager.ts";
import * as GitWorkflowService from "./GitWorkflowService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import { testVcsDriver } from "../vcs/testing/testVcsDriver.ts";

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("GitWorkflowService", (it) => {
  it.effect("finds a name among the refs of every namespace", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const cwd = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-ref-named-" });
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      const driver = yield* GitVcsDriver.GitVcsDriver;
      for (const args of [
        ["init", "-b", "main"],
        ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "--allow-empty", "-m", "init"],
        ["update-ref", "refs/remotes/upstream/feature/topic", "HEAD"],
        ["symbolic-ref", "refs/remotes/origin/alias", "refs/heads/main"],
        ["update-ref", "refs/mirror/origin/mirrored", "HEAD"],
      ]) {
        yield* driver.execute({ operation: "test.setupRepo", cwd, args });
      }
      const found = yield* Effect.forEach(
        ["main", "feature/topic", "alias", "mirrored", "t3/renamed", "feature/*"],
        (refName) => workflow.hasRefNamed({ cwd, refName }),
      );
      assert.deepEqual(found, [true, true, true, true, false, false]);
      const worktrees = yield* workflow.listWorktrees(cwd);
      assert.deepEqual(worktrees, [yield* fileSystem.realPath(cwd)]);
    }).pipe(
      Effect.scoped,
      Effect.provide(
        GitWorkflowService.layer.pipe(
          Layer.provide(VcsDriverRegistry.layer),
          Layer.provide(Layer.mock(GitManager.GitManager)({})),
          Layer.provideMerge(GitVcsDriver.layer),
          Layer.provideMerge(VcsProcess.layer),
          Layer.provideMerge(
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-ref-named-" }).pipe(
              Layer.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
            ),
          ),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    ),
  );

  it.effect("routes status, refs and stacked actions to the selected driver", () =>
    Effect.gen(function* () {
      const cwd = "/test-repo";
      const kind = VcsDriverKind.make("test-vcs");
      const capabilities: VcsDriverCapabilities = {
        kind,
        supportsWorktrees: false,
        supportsBookmarks: true,
        supportsAtomicSnapshot: true,
        supportsCommit: true,
        supportsPush: false,
        supportsPushDefaultRemote: false,
        supportsReviewDiff: false,
        supportsSparseCheckout: false,
        ignoreClassifier: "native",
      };
      const status: VcsStatusResult = {
        isRepo: true,
        isDefaultRef: true,
        refName: "trunk",
        hasPrimaryRemote: false,
        hasWorkingTreeChanges: true,
        workingTree: { files: [], insertions: 0, deletions: 0 },
        hasUpstream: true,
        aheadCount: 1,
        behindCount: 2,
        pr: null,
      };
      const commits: string[] = [];
      const driver = testVcsDriver({
        capabilities,
        workflow: {
          status: () => Effect.succeed(status),
          switchRef: (input) => Effect.succeed({ refName: input.refName }),
          commit: (input) =>
            Effect.sync(() => {
              commits.push(input.commitMessage ?? "");
              return { status: "created" as const, commitSha: "abc" };
            }),
        },
      });
      const handle = {
        kind,
        driver,
        repository: {
          rootPath: cwd,
          metadataPath: null,
          kind,
          freshness: {
            source: "live-local" as const,
            observedAt: yield* DateTime.now,
            expiresAt: Option.none(),
          },
        },
      };
      const workflow = yield* GitWorkflowService.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(VcsDriverRegistry.VcsDriverRegistry)({
              hasAdditionalDrivers: true,
              detect: () => Effect.succeed(handle),
              resolve: () => Effect.succeed(handle),
            }),
            Layer.mock(GitVcsDriver.GitVcsDriver)({}),
            Layer.mock(GitManager.GitManager)({}),
          ),
        ),
      );
      assert.deepEqual(yield* workflow.status({ cwd }), { ...status, capabilities });
      assert.deepEqual((yield* workflow.localStatus({ cwd })).capabilities, capabilities);
      assert.equal((yield* workflow.remoteStatus({ cwd }))?.aheadCount, 1);
      assert.equal(yield* workflow.currentBranch(cwd), "trunk");
      assert.deepEqual(yield* workflow.upstreamDivergence(cwd), {
        refName: "trunk",
        aheadCount: 1,
        behindCount: 2,
      });
      assert.isNull(yield* workflow.readRefSnapshot(cwd));
      assert.isNull(yield* workflow.readStatusRefreshRefs(cwd));
      assert.isNull(yield* workflow.readStatusPoll(cwd, "trunk", false));
      assert.equal(yield* workflow.repositoryRoot(cwd), cwd);
      assert.deepEqual(yield* workflow.switchRef({ cwd, refName: "topic" }), { refName: "topic" });
      const missing = yield* workflow
        .createWorktree({ cwd, refName: "topic", path: null })
        .pipe(Effect.flip);
      assert.include(missing, { _tag: "VcsUnsupportedOperationError", kind });
      for (const gitOnly of [
        workflow.removeWorktree({ cwd, path: "/worktree" }),
        workflow.updateWorktreeSubmodules({ cwd, worktreePath: "/worktree" }),
        workflow.resolvePublishedBranchRef(cwd, "topic"),
      ]) {
        assert.include(yield* Effect.flip(gitOnly), { _tag: "VcsUnsupportedOperationError", kind });
      }
      const action = { cwd, actionId: "test", commitMessage: "save" };
      const partial = yield* workflow
        .runStackedAction({ ...action, action: "commit_push" })
        .pipe(Effect.flip);
      assert.include(partial, { _tag: "VcsUnsupportedOperationError", operation: "push", kind });
      const moved = yield* workflow
        .runStackedAction({ ...action, action: "commit", expectedBranch: "other" })
        .pipe(Effect.flip);
      assert.include(moved.message, "other is no longer checked out");
      assert.deepEqual(commits, []);
      const events: string[] = [];
      const result = yield* workflow.runStackedAction(
        { ...action, action: "commit", expectedBranch: "trunk" },
        {
          progressReporter: {
            publish: (event) =>
              Effect.sync(() => {
                events.push(event.kind);
              }),
          },
        },
      );
      assert.deepEqual(commits, ["save"]);
      assert.equal(result.commit.commitSha, "abc");
      assert.deepEqual(events, ["action_started", "phase_started", "action_finished"]);
    }),
  );

  it.effect("removes a bare Git project's worktree while other drivers are registered", () =>
    Effect.gen(function* () {
      const removed: string[] = [];
      const workflow = yield* GitWorkflowService.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(VcsDriverRegistry.VcsDriverRegistry)({
              hasAdditionalDrivers: true,
              // A bare repository has no work tree, so detection finds none.
              detect: () => Effect.succeed(null),
            }),
            Layer.mock(GitVcsDriver.GitVcsDriver)({
              removeWorktree: (input) =>
                Effect.sync(() => {
                  removed.push(input.path);
                }),
            }),
            Layer.mock(GitManager.GitManager)({}),
          ),
        ),
      );
      yield* workflow.removeWorktree({ cwd: "/bare.git", path: "/worktree" });
      assert.deepEqual(removed, ["/worktree"]);
    }),
  );
});

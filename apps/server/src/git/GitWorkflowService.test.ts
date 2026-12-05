import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Option from "effect/Option";
import {
  DEFAULT_AUTOMATIC_GIT_FETCH_INTERVAL,
  GIT_VCS_KIND,
  GitCommandError,
  ProjectId,
  SourceControlProviderError,
  VcsDriverKind,
  type VcsStatusResult,
  type VcsDriverCapabilities,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as TestClock from "effect/testing/TestClock";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as FileSystem from "effect/FileSystem";

import * as ServerConfig from "../config.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as GitManager from "./GitManager.ts";
import * as GitWorkflowService from "./GitWorkflowService.ts";
import * as GitVcsDriver from "../vcs/GitVcsDriver.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProvisioningService from "../vcs/VcsProvisioningService.ts";
import { VcsPluginDrivers } from "../plugins/VcsPluginDrivers.ts";
import { testVcsDriver } from "../vcs/testing/testVcsDriver.ts";
import { PluginChangeRequests } from "../plugins/PluginChangeRequests.ts";
import * as PluginRefBatches from "../plugins/PluginRefBatches.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";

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

  it.effect("tells a removed folder and an unreadable plugin checkout from a plain one", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-non-repo-" });
      const plain = `${root}/plain`;
      const checkout = `${root}/kite`;
      yield* fileSystem.makeDirectory(plain);
      yield* fileSystem.makeDirectory(`${checkout}/.kite`, { recursive: true });
      yield* fileSystem.writeFileString(`${checkout}/.kite/HEAD`, "main\n");
      yield* fileSystem.makeDirectory(`${checkout}/app`);
      const workflow = yield* GitWorkflowService.GitWorkflowService;
      const reasons = yield* Effect.forEach([plain, `${root}/removed`, `${checkout}/app`], (cwd) =>
        Effect.all([workflow.status({ cwd }), workflow.localStatus({ cwd })]).pipe(
          Effect.map((statuses) =>
            statuses.map((status) => [status.isRepo, status.nonRepositoryReason]),
          ),
        ),
      );
      assert.deepEqual(reasons, [
        [
          [false, undefined],
          [false, undefined],
        ],
        [
          [false, "folderMissing"],
          [false, "folderMissing"],
        ],
        [
          [false, "pluginCheckout"],
          [false, "pluginCheckout"],
        ],
      ]);
      const provisioning = yield* VcsProvisioningService.VcsProvisioningService;
      const refused = yield* provisioning.initRepository({ cwd: checkout }).pipe(Effect.flip);
      assert.include(refused.message, "VCS plugin's checkout");
      assert.isFalse(yield* fileSystem.exists(`${checkout}/.git`));
    }).pipe(
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(GitWorkflowService.layer, VcsProvisioningService.layer).pipe(
          Layer.provide(VcsDriverRegistry.layer),
          Layer.provide(Layer.mock(GitManager.GitManager)({})),
          Layer.provide(
            // The plugin is installed but failed its check: none of its drivers is available.
            Layer.succeed(VcsPluginDrivers, {
              current: Effect.succeed(new Map()),
              hasAny: () => true,
              markers: () => [],
              installedMarkers: () => [".kite/HEAD"],
              available: () => [],
            } as unknown as VcsPluginDrivers["Service"]),
          ),
          Layer.provideMerge(GitVcsDriver.layer),
          Layer.provideMerge(VcsProcess.layer),
          Layer.provideMerge(
            ServerConfig.layerTest(process.cwd(), { prefix: "t3-non-repo-" }).pipe(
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
        workingTree: {
          files: [{ path: "a.txt", insertions: 1, deletions: 0 }],
          insertions: 1,
          deletions: 0,
        },
        hasUpstream: true,
        aheadCount: 1,
        behindCount: 2,
        pr: null,
      };
      const commits: string[] = [];
      const written: Array<{
        summary: string;
        patch: string;
        subjects: ReadonlyArray<string> | undefined;
        includeBranch: boolean | undefined;
      }> = [];
      const branches: string[] = [];
      const diffPaths: Array<ReadonlyArray<string> | undefined> = [];
      const projects: Array<string | undefined> = [];
      let remoteFetches = 0;
      const fetchedPrefixes: string[] = [];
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
          workingDiff: (input) =>
            Effect.sync(() => {
              diffPaths.push(input.filePaths);
              return "diff --git a/a.txt b/a.txt";
            }),
          recentCommitSubjects: () => Effect.succeed(["Fix the parser"]),
          listRefs: (input) =>
            Effect.succeed({
              refs:
                input.refKind === "remote"
                  ? [{ name: "origin/trunk", isRemote: true, remoteName: "origin" }]
                  : [{ name: "trunk" }, { name: "feature/change-a-txt" }],
            } as never),
          createBranch: (input) =>
            Effect.sync(() => {
              branches.push(input.refName);
            }),
          fetchRemote: () =>
            Effect.sync(() => {
              remoteFetches++;
            }),
          fetchRefs: (input) =>
            Effect.sync(() => {
              fetchedPrefixes.push(input.refPrefix);
              return { brought: [] };
            }),
        },
      });
      let detections = 0;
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
              detect: () =>
                Effect.sync(() => {
                  detections += 1;
                  return handle;
                }),
              resolve: () => Effect.succeed(handle),
            }),
            Layer.mock(GitVcsDriver.GitVcsDriver)({}),
            Layer.mock(GitManager.GitManager)({
              writeCommitMessage: (input) =>
                Effect.sync(() => {
                  projects.push(input.projectId);
                  written.push({
                    summary: input.summary,
                    patch: input.patch,
                    subjects: input.subjects,
                    includeBranch: input.includeBranch,
                  });
                  return {
                    commitMessage: "Change a.txt",
                    ...(input.includeBranch ? { branch: "change-a-txt" } : {}),
                  };
                }),
            }),
          ),
        ),
      );
      assert.deepEqual(yield* workflow.status({ cwd }), { ...status, capabilities });
      assert.deepEqual((yield* workflow.localStatus({ cwd })).capabilities, capabilities);
      // The remote is fetched as Git's is: unless the caller opts out, once per interval.
      yield* workflow.remoteStatus({ cwd }, { refreshUpstream: false });
      assert.equal(remoteFetches, 0);
      assert.equal((yield* workflow.remoteStatus({ cwd }))?.aheadCount, 1);
      yield* workflow.remoteStatus({ cwd });
      assert.equal(remoteFetches, 1);
      yield* workflow.fetchRefs({ cwd, refPrefix: "users/alice/" });
      assert.deepEqual(fetchedPrefixes, ["users/alice/"]);
      assert.equal(yield* workflow.currentBranch(cwd), "trunk");
      // The branch and its owner come from one detection, so they cannot disagree.
      const detectionsBefore = detections;
      assert.deepEqual(yield* workflow.headRef(cwd), { refName: "trunk", kind });
      assert.equal(detections, detectionsBefore + 1);
      assert.deepEqual(yield* workflow.upstreamDivergence(cwd), {
        refName: "trunk",
        aheadCount: 1,
        behindCount: 2,
      });
      assert.isNull(yield* workflow.readRefSnapshot(cwd));
      assert.isNull(yield* workflow.readStatusRefreshRefs(cwd));
      assert.isNull(yield* workflow.readStatusPoll(cwd, "trunk", false));
      // The scheduled poll fetches a plugin's remote where it fetches Git's upstream, and its
      // status read then opts out. A plugin has no digest, and none inside the interval.
      assert.isNull(yield* workflow.readStatusPoll(cwd, "trunk", true));
      assert.equal(remoteFetches, 1);
      yield* TestClock.adjust(DEFAULT_AUTOMATIC_GIT_FETCH_INTERVAL);
      assert.isNull(yield* workflow.readStatusPoll(cwd, "trunk", false));
      assert.equal(remoteFetches, 1);
      assert.isNull(yield* workflow.readStatusPoll(cwd, "trunk", true));
      assert.equal(remoteFetches, 2);
      assert.isNull(yield* workflow.resolvePublishedBranchRef(cwd, "topic"));
      assert.equal(yield* workflow.repositoryRoot(cwd), cwd);
      assert.deepEqual(yield* workflow.switchRef({ cwd, refName: "topic" }), { refName: "topic" });
      const missing = yield* workflow
        .createWorktree({ cwd, refName: "topic", path: null })
        .pipe(Effect.flip);
      assert.include(missing, { _tag: "VcsUnsupportedOperationError", kind });
      for (const gitOnly of [
        workflow.removeWorktree({ cwd, path: "/worktree" }),
        workflow.updateWorktreeSubmodules({ cwd, worktreePath: "/worktree" }),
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
      // A typed message with nothing changed among the selection is skipped, as for Git.
      const unchanged = yield* workflow.runStackedAction({
        ...action,
        action: "commit",
        filePaths: ["gone.txt"],
      });
      assert.equal(unchanged.commit.status, "skipped_no_changes");
      assert.deepEqual(commits, ["save"]);

      // Without a typed message, it is written from the driver's status, patch and log, as for Git.
      yield* workflow.runStackedAction({
        cwd,
        actionId: "generated",
        action: "commit",
        projectId: ProjectId.make("project-1"),
      });
      // Committing everything still names the files, for a diff that takes a file list.
      assert.deepEqual(diffPaths, [["a.txt"]]);
      assert.deepEqual(projects, ["project-1"]);
      const writtenFor = (includeBranch: boolean) => ({
        summary: "a.txt (+1 -0)",
        patch: "diff --git a/a.txt b/a.txt",
        subjects: ["Fix the parser"],
        includeBranch,
      });
      assert.deepEqual(written, [writtenFor(false)]);
      assert.deepEqual(commits, ["save", "Change a.txt"]);

      // On a new branch: named with the message, made unique among the driver's refs.
      const onBranch = yield* workflow.runStackedAction({
        cwd,
        actionId: "branch",
        action: "commit",
        featureBranch: true,
      });
      assert.deepEqual(written, [writtenFor(false), writtenFor(true)]);
      assert.deepEqual(branches, ["feature/change-a-txt-2"]);
      assert.deepEqual(onBranch.branch, { status: "created", name: "feature/change-a-txt-2" });
      assert.deepEqual(commits, ["save", "Change a.txt", "Change a.txt"]);
      // A name the plugin could not read back is refused before a branch is started.
      const lineBreak = yield* workflow
        .runStackedAction({
          cwd,
          actionId: "line-break",
          action: "commit",
          featureBranch: true,
          filePaths: ["a\nb.txt"],
          commitMessage: "save",
        })
        .pipe(Effect.flip);
      assert.include(lineBreak, { _tag: "VcsUnsupportedOperationError" });
      assert.deepEqual(branches, ["feature/change-a-txt-2"]);
      // So is one among all the changes, when none are selected.
      const statusFiles = status.workingTree.files;
      (status.workingTree as { files: typeof statusFiles }).files = [
        ...statusFiles,
        { path: "c\nd.txt", insertions: 1, deletions: 0 },
      ];
      const allFiles = yield* workflow
        .runStackedAction({ cwd, actionId: "all", action: "commit", featureBranch: true })
        .pipe(Effect.flip);
      assert.include(allFiles, { _tag: "VcsUnsupportedOperationError" });
      assert.deepEqual(branches, ["feature/change-a-txt-2"]);
      (status.workingTree as { files: typeof statusFiles }).files = statusFiles;

      // A remote-tracking base is checked against the driver's remote refs.
      assert.isTrue(yield* workflow.hasCommit({ cwd, refName: "refs/remotes/origin/trunk" }));
      assert.isFalse(yield* workflow.hasCommit({ cwd, refName: "refs/remotes/origin/gone" }));

      // A driver that commits every change refuses selected files before starting a branch.
      const removed: Array<{ path: string; keepRef: boolean | undefined }> = [];
      let pendingFiles: VcsStatusResult["workingTree"]["files"] = [];
      const wholeOnly = {
        ...handle,
        driver: testVcsDriver({
          capabilities: { ...capabilities, supportsPartialCommit: false },
          workflow: {
            ...driver.workflow!,
            status: (input) =>
              Effect.sync(() =>
                input.cwd === "/worktrees/topic"
                  ? { ...status, workingTree: { ...status.workingTree, files: pendingFiles } }
                  : status,
              ),
            createWorktree: (input) =>
              Effect.succeed({
                worktree: { path: "/worktrees/topic", projectPath: null, refName: input.refName },
              }),
            removeWorktree: (input) =>
              Effect.sync(() => {
                removed.push({ path: input.path, keepRef: input.keepRef });
              }),
          },
        }),
      };
      const refusingWorkflow = yield* GitWorkflowService.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(VcsDriverRegistry.VcsDriverRegistry)({
              hasAdditionalDrivers: true,
              detect: () => Effect.succeed(wholeOnly),
              resolve: () => Effect.succeed(wholeOnly),
            }),
            Layer.mock(GitVcsDriver.GitVcsDriver)({}),
            Layer.mock(GitManager.GitManager)({}),
          ),
        ),
      );
      const refused = yield* refusingWorkflow
        .runStackedAction({
          cwd,
          actionId: "partial",
          action: "commit",
          featureBranch: true,
          filePaths: ["a.txt"],
          commitMessage: "save",
        })
        .pipe(Effect.flip);
      assert.include(refused, { _tag: "VcsUnsupportedOperationError" });
      assert.deepEqual(branches, ["feature/change-a-txt-2"]);

      // A new checkout without the project's folder lets the launch choose, as for Git.
      let missingFolder:
        | Parameters<NonNullable<GitVcsDriver.CreateWorktreeOptions["onMissingProjectFolder"]>>[0]
        | null = null;
      yield* refusingWorkflow.createWorktree(
        { cwd: `${cwd}/app`, refName: "trunk", newRefName: "topic", path: null },
        {
          onMissingProjectFolder: (input) =>
            Effect.sync(() => {
              missingFolder = input;
            }),
        },
      );
      assert.equal(missingFolder!.root, "/worktrees/topic");
      yield* missingFolder!.verify;
      // Work saved there while the launch waited is never discarded.
      pendingFiles = [{ path: "draft.txt", insertions: 1, deletions: 0 }];
      yield* missingFolder!.discard("topic").pipe(Effect.flip);
      assert.deepEqual(removed, []);
      pendingFiles = [];
      yield* missingFolder!.discard("topic");
      // The branch was made for this checkout: the plugin need not keep it.
      assert.deepEqual(removed, [{ path: "/worktrees/topic", keepRef: false }]);
      // A branch the plugin keeps would be created again on the retry.
      const kept = yield* missingFolder!.discard("trunk").pipe(Effect.flip);
      assert.include(kept.message, "keeps the branch trunk");
    }),
  );

  it.effect("reads a plugin's branch with readHead, and from its status without one", () =>
    Effect.gen(function* () {
      const cwd = "/test-repo";
      const kind = VcsDriverKind.make("test-vcs");
      const observedAt = yield* DateTime.now;
      const branchesOf = Effect.fn("test.branchesOf")(function* (
        readHead: ((input: { readonly cwd: string }) => Effect.Effect<string | null>) | undefined,
      ) {
        let statusReads = 0;
        const driver = testVcsDriver({
          workflow: {
            status: () =>
              Effect.sync(() => {
                statusReads++;
                return { isRepo: true, refName: "from-status" } as VcsStatusResult;
              }),
            ...(readHead ? { readHead } : {}),
          },
        });
        const handle = {
          kind,
          driver,
          repository: {
            rootPath: cwd,
            metadataPath: null,
            kind,
            freshness: { source: "live-local" as const, observedAt, expiresAt: Option.none() },
          },
        };
        const workflow = yield* GitWorkflowService.make.pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.mock(VcsDriverRegistry.VcsDriverRegistry)({
                hasAdditionalDrivers: true,
                detect: () => Effect.succeed(handle),
              }),
              Layer.mock(GitVcsDriver.GitVcsDriver)({}),
              Layer.mock(GitManager.GitManager)({}),
            ),
          ),
        );
        const branch = yield* workflow.currentBranch(cwd);
        const head = yield* workflow.headRef(cwd);
        return { branch, head: head?.refName, statusReads };
      });
      assert.deepEqual(yield* branchesOf(() => Effect.succeed("topic")), {
        branch: "topic",
        head: "topic",
        statusReads: 0,
      });
      assert.deepEqual(yield* branchesOf(() => Effect.succeed(null)), {
        branch: null,
        head: null,
        statusReads: 0,
      });
      assert.deepEqual(yield* branchesOf(undefined), {
        branch: "from-status",
        head: "from-status",
        statusReads: 2,
      });
    }),
  );

  it.effect("forgets what a prefix fetch brought once one of its branches is used", () =>
    Effect.gen(function* () {
      const cwd = "/test-repo";
      const kind = VcsDriverKind.make("test-vcs");
      const server: Record<string, ReadonlyArray<string>> = {
        "u/a": ["u/a1", "u/a2", "u/a3"],
        "u/b": ["u/b1", "u/b2"],
        "u/c": ["u/c1", "u/c2"],
      };
      const forgotten: Array<ReadonlyArray<string>> = [];
      const forgotTwice = yield* Deferred.make<void>();
      const driver = testVcsDriver({
        capabilities: {
          kind,
          supportsWorktrees: false,
          supportsBookmarks: false,
          supportsAtomicSnapshot: false,
          supportsCommit: false,
          supportsPush: false,
          supportsPushDefaultRemote: false,
          supportsReviewDiff: false,
          supportsSparseCheckout: false,
          ignoreClassifier: "native",
          supportsFetchRefs: true,
          supportsForgetRefs: true,
        },
        workflow: {
          switchRef: (input) => Effect.succeed({ refName: input.refName }),
          fetchRefs: (input) =>
            Effect.succeed({
              brought: server[input.refPrefix] ?? [],
              // A fetch that brings branches and then fails, such as on finding no match.
              ...(input.refPrefix === "u/c"
                ? {
                    failure: new GitCommandError({
                      operation: "test.fetchRefs",
                      command: "fetchRefs",
                      cwd,
                      detail: "No branches start with u/c",
                    }),
                  }
                : {}),
            }),
          forgetRefs: (input) =>
            Effect.gen(function* () {
              forgotten.push(input.refNames);
              if (forgotten.length === 2) Deferred.doneUnsafe(forgotTwice, Effect.void);
              if (input.refNames.includes("u/c2"))
                return yield* new GitCommandError({
                  operation: "test.forgetRefs",
                  command: "forgetRefs",
                  cwd,
                  detail: "The plugin's ref-forget command timed out.",
                });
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
      yield* workflow.fetchRefs({ cwd, refPrefix: "u/a" });
      yield* workflow.fetchRefs({ cwd, refPrefix: "u/b" });
      yield* workflow.refPicked({ cwd, refName: "u/a1" });
      assert.deepEqual(forgotten, [["u/a2", "u/a3"]]);
      // A branch used for work without a picker, such as a switch, counts as picked too.
      yield* workflow.switchRef({ cwd, refName: "u/b2" });
      yield* Deferred.await(forgotTwice);
      assert.deepEqual(forgotten, [["u/a2", "u/a3"], ["u/b1"]]);
      // The failure reaches the picker, and what the fetch brought is still forgotten later.
      const failed = yield* workflow.fetchRefs({ cwd, refPrefix: "u/c" }).pipe(Effect.flip);
      assert.include(failed.message, "No branches start with u/c");
      // A forget that fails reaches the picker that waits on it.
      const unforgotten = yield* workflow.refPicked({ cwd, refName: "u/c1" }).pipe(Effect.flip);
      assert.include(unforgotten.message, "ref-forget command timed out");
      assert.deepEqual(forgotten.at(-1), ["u/c2"]);
    }).pipe(
      Effect.scoped,
      Effect.provide(PluginRefBatches.layer.pipe(Layer.provide(SqlitePersistence.layerMemory))),
    ),
  );

  it.effect("shows a pick the first forget failure while another checkout still waits", () =>
    Effect.gen(function* () {
      const kind = VcsDriverKind.make("test-vcs");
      const observedAt = yield* DateTime.now;
      const handleFor = (cwd: string) => ({
        kind,
        driver: testVcsDriver({
          capabilities: {
            kind,
            supportsWorktrees: false,
            supportsBookmarks: false,
            supportsAtomicSnapshot: false,
            supportsCommit: false,
            supportsPush: false,
            supportsPushDefaultRemote: false,
            supportsReviewDiff: false,
            supportsSparseCheckout: false,
            ignoreClassifier: "native",
            supportsFetchRefs: true,
            supportsForgetRefs: true,
          },
          workflow: {
            fetchRefs: () => Effect.succeed({ brought: ["u/x1", "u/x2"] }),
            // Checkout B's forget never ends, as one behind a hung fetch.
            forgetRefs: () =>
              cwd === "/repo-b"
                ? Effect.never
                : Effect.fail(
                    new GitCommandError({
                      operation: "test.forgetRefs",
                      command: "forgetRefs",
                      cwd,
                      detail: "The plugin's ref-forget command failed.",
                    }),
                  ),
          },
        }),
        repository: {
          rootPath: cwd,
          metadataPath: null,
          kind,
          freshness: { source: "live-local" as const, observedAt, expiresAt: Option.none() },
        },
      });
      const workflow = yield* GitWorkflowService.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(VcsDriverRegistry.VcsDriverRegistry)({
              hasAdditionalDrivers: true,
              detect: (input) => Effect.succeed(handleFor(input.cwd)),
              resolve: (input) => Effect.succeed(handleFor(input.cwd)),
            }),
            Layer.mock(GitVcsDriver.GitVcsDriver)({}),
            Layer.mock(GitManager.GitManager)({}),
          ),
        ),
      );
      yield* workflow.fetchRefs({ cwd: "/repo-a", refPrefix: "u/x" });
      yield* workflow.fetchRefs({ cwd: "/repo-b", refPrefix: "u/x" });
      const failed = yield* workflow
        .refPicked({ cwd: "/repo-a", refName: "u/x1" })
        .pipe(Effect.flip);
      assert.include(failed.message, "ref-forget command failed");
    }).pipe(
      Effect.scoped,
      Effect.provide(PluginRefBatches.layer.pipe(Layer.provide(SqlitePersistence.layerMemory))),
    ),
  );

  it.effect("opens a change request through the host plugin serving a driver's repository", () =>
    Effect.gen(function* () {
      const cwd = "/kite-repo";
      const kind = VcsDriverKind.make("kite");
      const capabilities: VcsDriverCapabilities = {
        kind,
        supportsWorktrees: false,
        supportsBookmarks: false,
        supportsAtomicSnapshot: false,
        supportsCommit: true,
        supportsPush: true,
        supportsPushDefaultRemote: false,
        supportsReviewDiff: false,
        supportsSparseCheckout: false,
        ignoreClassifier: "native",
      };
      const calls: string[] = [];
      let pushed = false;
      let committed = false;
      let refName = "feature";
      let repository = "perch\0nest";
      let duringPush = () => {};
      let duringBaseRead = () => {};
      const status = (): VcsStatusResult => ({
        isRepo: true,
        isDefaultRef: false,
        refName,
        hasPrimaryRemote: true,
        hasWorkingTreeChanges: !committed,
        workingTree: {
          files: committed ? [] : [{ path: "a.txt", insertions: 1, deletions: 0 }],
          insertions: committed ? 0 : 1,
          deletions: 0,
        },
        hasUpstream: pushed,
        aheadCount: 0,
        behindCount: 0,
        pr: null,
      });
      const handle = {
        kind,
        driver: testVcsDriver({
          capabilities,
          workflow: {
            status: () => Effect.sync(status),
            workingDiff: () => Effect.succeed("diff --git a/a.txt b/a.txt"),
            commit: (input) =>
              Effect.sync(() => {
                calls.push(`commit ${input.commitMessage}`);
                committed = true;
                return { status: "created" as const, commitSha: "abc" };
              }),
            push: () =>
              Effect.sync(() => {
                calls.push("push");
                pushed = true;
                duringPush();
                // As the remote names it, which is not how the checkout does.
                return { status: "pushed" as const, branch: "refs/heads/feature" };
              }),
            recentCommitSubjects: () => Effect.succeed(["Teach kites to land"]),
            createBranch: (input) =>
              Effect.sync(() => {
                calls.push(`branch ${input.refName}`);
              }),
          },
        }),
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
      const provider = { kind: "perch", name: "Perch", baseUrl: "https://perch.example" } as never;
      let creates = true;
      let base: string | null = "trunk";
      let found: GitManager.GitBranchPullRequest | null = null;
      const pullRequest = (state: "open" | "merged"): GitManager.GitBranchPullRequest => ({
        number: 41,
        title: "Teach kites to land",
        url: "https://perch.example/nest/review/41",
        baseRef: "trunk",
        headRef: "feature",
        state,
        updatedAt: null,
        repositoryKey: "perch.example/nest",
      });
      const contentInputs: Array<Record<string, unknown>> = [];
      const notedStates: string[] = [];
      const workflow = yield* GitWorkflowService.make.pipe(
        Effect.provide(
          Layer.mergeAll(
            Layer.mock(VcsDriverRegistry.VcsDriverRegistry)({
              hasAdditionalDrivers: true,
              detect: () => Effect.succeed(handle),
              resolve: () => Effect.succeed(handle),
            }),
            Layer.mock(GitVcsDriver.GitVcsDriver)({}),
            Layer.mock(GitManager.GitManager)({
              writePullRequestContent: (input) =>
                Effect.sync(() => {
                  contentInputs.push(input);
                  return { title: "Teach kites to land", body: "Softer landings." };
                }),
              notePullRequestState: (pr) =>
                Effect.sync(() => {
                  notedStates.push(`${pr.number}:${pr.state}`);
                }),
            }),
            Layer.mock(PluginChangeRequests)({
              readsByNumber: () => false,
              handles: () => Effect.succeed(true),
              hostCreates: () => creates,
              host: () => Effect.sync(() => ({ provider, repository, creates })),
              defaultBranch: () =>
                Effect.sync(() => {
                  duringBaseRead();
                  return base;
                }),
              // As the service: held to a repository, another one's answer is refused.
              find: (input) =>
                input.repository !== undefined && input.repository !== repository
                  ? Effect.fail(
                      new SourceControlProviderError({
                        provider: "perch" as never,
                        operation: "listChangeRequests",
                        cwd,
                        detail: "The repository's remote changed during this action. Try again.",
                      }),
                    )
                  : Effect.sync(() => found),
              create: (input) =>
                Effect.sync(() => {
                  calls.push(`create ${input.branch} -> ${input.baseBranch}: ${input.title}`);
                  found = pullRequest("open");
                  return {
                    status: "created" as const,
                    url: found.url,
                    number: found.number,
                    baseBranch: "trunk",
                    headBranch: "feature",
                    title: input.title,
                  };
                }),
            }),
          ),
        ),
      );

      // Status names the host and says a change request can be opened from this branch.
      const before = yield* workflow.status({ cwd });
      assert.deepInclude(before, { sourceControlProvider: provider, pr: null });
      assert.strictEqual(before.capabilities?.supportsChangeRequests, true);
      assert.strictEqual(before.aheadOfDefaultCount, 1);

      const phases: string[] = [];
      const result = yield* workflow.runStackedAction(
        {
          cwd,
          actionId: "pr",
          action: "commit_push_pr",
          commitMessage: "Land softly",
          projectId: ProjectId.make("project-1"),
        },
        {
          progressReporter: {
            publish: (event) =>
              Effect.sync(() => {
                if (event.kind === "action_started") phases.push(...event.phases);
              }),
          },
        },
      );
      // The body is written from the driver's log and the changes this action committed, which
      // are read before the commit takes them out of the working tree.
      assert.deepEqual(phases, ["commit", "push", "pr"]);
      assert.deepEqual(calls, [
        "commit Land softly",
        "push",
        "create feature -> trunk: Teach kites to land",
      ]);
      assert.deepInclude(contentInputs[0], {
        baseBranch: "trunk",
        headBranch: "feature",
        subjects: ["Teach kites to land"],
        diffSummary: "a.txt (+1 -0)",
        diffPatch: "diff --git a/a.txt b/a.txt",
        projectId: "project-1",
      });
      assert.deepInclude(result.pr, { status: "created", number: 41 });
      // No plugin is installed here, so the host's own terms are the generic ones.
      assert.deepEqual(result.toast, {
        title: "Created change request #41",
        description: "Teach kites to land",
        cta: {
          kind: "open_pr",
          label: "View change request",
          url: "https://perch.example/nest/review/41",
        },
      });

      // The branch's change request then shows in status, and a second request reopens it.
      assert.deepInclude((yield* workflow.status({ cwd })).pr, { number: 41, state: "open" });
      const again = yield* workflow.runStackedAction({
        cwd,
        actionId: "again",
        action: "create_pr",
      });
      assert.deepInclude(again.pr, { status: "opened_existing", number: 41 });
      assert.strictEqual(calls.length, 3);
      found = pullRequest("merged");
      assert.strictEqual((yield* workflow.remoteStatus({ cwd }))?.pr?.state, "merged");
      // What status found is passed on, so a thread's link need not wait for the next sweep.
      assert.deepStrictEqual(notedStates, ["41:open", "41:merged"]);

      // From the base branch the request is refused before the branch is pushed.
      found = null;
      pushed = false;
      base = "feature";
      const fromBase = yield* workflow
        .runStackedAction({ cwd, actionId: "base", action: "create_pr" })
        .pipe(Effect.flip);
      assert.include(fromBase.message, "feature is the base branch");
      assert.strictEqual(calls.length, 3);
      // With no default branch, an action starting its own branch is refused before it does.
      base = null;
      committed = false;
      const noBase = yield* workflow
        .runStackedAction({
          cwd,
          actionId: "no-base",
          action: "commit_push_pr",
          commitMessage: "Publish me",
          featureBranch: true,
        })
        .pipe(Effect.flip);
      assert.include(noBase.message, "default branch is unknown");
      assert.strictEqual(calls.length, 3);
      base = "trunk";

      // The push went from one branch to one repository: another branch checked out or a remote
      // changed while it ran gets no change request.
      for (const [change, message] of [
        [() => (refName = "hotfix"), "hotfix was checked out during this action"],
        [() => (repository = "perch\0other"), "remote changed during this action"],
      ] as const) {
        pushed = false;
        duringPush = change;
        const moved = yield* workflow
          .runStackedAction({ cwd, actionId: "moved", action: "create_pr" })
          .pipe(Effect.flip);
        assert.include(moved.message, message);
        refName = "feature";
        repository = "perch\0nest";
      }
      duringPush = () => {};
      // Another one checked out while the base was read is not opened in its place, nor pushed:
      // the action holds to the branch it began on, with or without something to push.
      for (const published of [true, false]) {
        pushed = published;
        const pushes = calls.filter((call) => call === "push").length;
        duringBaseRead = () => (refName = "hotfix");
        const elsewhere = yield* workflow
          .runStackedAction({ cwd, actionId: "elsewhere", action: "create_pr" })
          .pipe(Effect.flip);
        assert.include(elsewhere.message, "which began on feature");
        assert.strictEqual(calls.filter((call) => call === "push").length, pushes);
        duringBaseRead = () => {};
        refName = "feature";
      }
      assert.strictEqual(calls.filter((call) => call.startsWith("create")).length, 1);

      // A host that cannot create leaves the action unsupported, before anything runs.
      creates = false;
      found = null;
      const refused = yield* workflow
        .runStackedAction({ cwd, actionId: "refused", action: "commit_push_pr" })
        .pipe(Effect.flip);
      assert.include(refused, { _tag: "VcsUnsupportedOperationError", operation: "create_pr" });
      assert.strictEqual(
        (yield* workflow.status({ cwd })).capabilities?.supportsChangeRequests,
        false,
      );
    }),
  );

  it.effect(
    "checks a host plugin's change request out from its branch in a VCS plugin's repository",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const cwd = yield* fileSystem
          .makeTempDirectoryScoped({ prefix: "t3-plugin-pr-checkout-" })
          .pipe(Effect.flatMap(fileSystem.realPath));
        const kind = VcsDriverKind.make("kite");
        const calls: string[] = [];
        const forgotten: Array<ReadonlyArray<string>> = [];
        const forgot = yield* Deferred.make<void>();
        let files: VcsStatusResult["workingTree"]["files"] = [];
        let localRefs: Array<{ name: string; worktreePath: string | null; current?: boolean }> = [];
        let aheadCount = 0;
        let pulledFrom: string | null = null;
        const status = (): VcsStatusResult => ({
          isRepo: true,
          isDefaultRef: true,
          refName: "main",
          hasPrimaryRemote: true,
          hasWorkingTreeChanges: files.length > 0,
          workingTree: { files, insertions: 0, deletions: 0 },
          hasUpstream: true,
          aheadCount,
          behindCount: 0,
          pr: null,
        });
        const handle = {
          kind,
          driver: testVcsDriver({
            capabilities: {
              kind,
              supportsWorktrees: true,
              supportsBookmarks: false,
              supportsAtomicSnapshot: false,
              supportsCommit: false,
              supportsPush: false,
              supportsPushDefaultRemote: false,
              supportsReviewDiff: false,
              supportsSparseCheckout: false,
              ignoreClassifier: "native",
              supportsFetchBase: true,
              supportsFetchRefs: true,
              supportsForgetRefs: true,
            },
            workflow: {
              status: () => Effect.sync(status),
              listRefs: () =>
                Effect.sync(() => ({
                  refs: localRefs.map((ref) => ({ current: false, ...ref, isDefault: false })),
                  isRepo: true,
                  hasPrimaryRemote: true,
                  nextCursor: null,
                  totalCount: localRefs.length,
                })),
              fetchRefs: () =>
                Effect.succeed({ brought: ["server/feature/pr", "server/feature/other"] }),
              forgetRefs: (input) =>
                Effect.sync(() => {
                  forgotten.push(input.refNames);
                  Deferred.doneUnsafe(forgot, Effect.void);
                }),
              // As a VCS that names a fetched branch by its remote, as its ref list does.
              fetchWorktreeBase: (input) =>
                Effect.sync(() => {
                  calls.push(`fetchBase ${input.refName}`);
                  return { baseRef: `server/${input.refName}` };
                }),
              createWorktree: (input) =>
                Effect.gen(function* () {
                  calls.push(
                    `createWorktree ${input.refName} ${input.newRefName} ${input.baseRefName}`,
                  );
                  const path = `${cwd}-worktree`;
                  yield* fileSystem.makeDirectory(path, { recursive: true }).pipe(Effect.orDie);
                  return {
                    worktree: {
                      path,
                      projectPath: path,
                      refName: input.newRefName ?? input.refName,
                    },
                  };
                }),
              checkoutBranch: (input) =>
                Effect.sync(() => {
                  calls.push(`checkoutBranch ${input.refName} ${input.baseRef}`);
                }),
              pull: (input) =>
                Effect.sync(() => {
                  calls.push(`pull ${input.cwd}`);
                  return {
                    status: "pulled" as const,
                    refName: "feature/pr",
                    upstreamRef: pulledFrom,
                  };
                }),
            },
          }),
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
        const provider = {
          kind: "perch",
          name: "Perch",
          baseUrl: "https://perch.example",
        } as never;
        let state: "open" | "closed" = "open";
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
              Layer.mock(PluginChangeRequests)({
                readsByNumber: () => true,
                handles: () => Effect.succeed(true),
                hostCreates: () => false,
                host: () => Effect.succeed({ provider, repository: "perch\0nest", creates: false }),
                read: (input) =>
                  Effect.sync(() => ({
                    provider: "perch" as never,
                    number: Number(input.reference.replace("#", "")),
                    title: "Teach kites to land",
                    url: "https://perch.example/nest/review/41",
                    baseRefName: "main",
                    headRefName: "feature/pr",
                    state,
                    updatedAt: Option.none(),
                  })),
              }),
            ),
          ),
        );
        // The host reads it by number and the VCS fetches its branch, so both places are offered.
        assert.deepEqual(
          (yield* workflow.localStatus({ cwd })).capabilities?.changeRequestCheckout,
          ["local", "worktree"],
        );
        yield* workflow.fetchRefs({ cwd, refPrefix: "feature/" });
        const created = yield* workflow.preparePullRequestThread({
          cwd,
          reference: "#41",
          mode: "worktree",
        });
        assert.deepInclude(created, {
          branch: "feature/pr",
          worktreePath: `${cwd}-worktree`,
          isOnPullRequestHead: true,
        });
        assert.deepInclude(created.pullRequest, { number: 41, headBranch: "feature/pr" });
        assert.deepEqual(calls, [
          "fetchBase feature/pr",
          "createWorktree server/feature/pr feature/pr server/feature/pr",
        ]);
        // The branch it was created from is used, so the fetch that brought it forgets only the rest.
        yield* Deferred.await(forgot);
        assert.deepEqual(forgotten, [["server/feature/other"]]);

        // Again, the branch's worktree is the pull request's, brought up to its head.
        calls.length = 0;
        localRefs = [{ name: "feature/pr", worktreePath: `${cwd}-worktree` }];
        const reused = yield* workflow.preparePullRequestThread({
          cwd,
          reference: "41",
          mode: "worktree",
        });
        assert.deepInclude(reused, { worktreePath: `${cwd}-worktree`, isOnPullRequestHead: true });
        assert.deepEqual(calls, ["fetchBase feature/pr", `pull ${cwd}-worktree`]);
        // Commits of its own keep it off the head, though the pull succeeds.
        aheadCount = 1;
        const ahead = yield* workflow.preparePullRequestThread({
          cwd,
          reference: "41",
          mode: "worktree",
        });
        assert.deepInclude(ahead, { isOnPullRequestHead: false });
        aheadCount = 0;
        // So does a pull that followed another branch.
        pulledFrom = "server/main";
        const elsewhere = yield* workflow.preparePullRequestThread({
          cwd,
          reference: "41",
          mode: "worktree",
        });
        assert.deepInclude(elsewhere, { isOnPullRequestHead: false });
        pulledFrom = "server/feature/pr";
        const followed = yield* workflow.preparePullRequestThread({
          cwd,
          reference: "41",
          mode: "worktree",
        });
        assert.deepInclude(followed, { isOnPullRequestHead: true });
        pulledFrom = null;

        // A plugin may mark the folder's branch current and list no worktree for the folder.
        calls.length = 0;
        localRefs = [{ name: "feature/pr", worktreePath: null, current: true }];
        const inFolder = yield* workflow
          .preparePullRequestThread({ cwd, reference: "41", mode: "worktree" })
          .pipe(Effect.flip);
        assert.include(inFolder.message, "already checked out in the main repo");
        assert.deepEqual(calls, []);

        // In the folder, tracked changes refuse it; untracked files stay, as Git's check does.
        calls.length = 0;
        localRefs = [];
        files = [{ path: "a.txt", insertions: 1, deletions: 0 }];
        const refused = yield* workflow
          .preparePullRequestThread({ cwd, reference: "41", mode: "local" })
          .pipe(Effect.flip);
        assert.include(refused.message, "uncommitted changes");
        assert.deepEqual(calls, []);
        files = [{ path: "notes.txt", insertions: 1, deletions: 0, untracked: true }];
        const local = yield* workflow.preparePullRequestThread({
          cwd,
          reference: "41",
          mode: "local",
        });
        assert.deepInclude(local, { branch: "feature/pr", worktreePath: null });
        assert.deepEqual(calls, [
          "fetchBase feature/pr",
          "checkoutBranch feature/pr server/feature/pr",
        ]);

        // A closed one's branch may be gone or moved on.
        state = "closed";
        const closed = yield* workflow
          .preparePullRequestThread({ cwd, reference: "41", mode: "worktree" })
          .pipe(Effect.flip);
        assert.include(closed.message, "only an open one");
      }).pipe(
        Effect.scoped,
        Effect.provide(PluginRefBatches.layer.pipe(Layer.provide(SqlitePersistence.layerMemory))),
      ),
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

      // A checkout whose plugin is off has no driver either, and is never handed to Git: a
      // forced `git worktree remove` would skip the checks the plugin's own removal makes.
      const fileSystem = yield* FileSystem.FileSystem;
      const checkout = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-plugin-off-" });
      yield* fileSystem.makeDirectory(`${checkout}/.kite`);
      yield* fileSystem.writeFileString(`${checkout}/.kite/HEAD`, "feature\n");
      yield* fileSystem.writeFileString(`${checkout}/.git`, "gitdir: /bare.git/worktrees/x\n");
      for (const hasAdditionalDrivers of [true, false]) {
        const guarded = yield* GitWorkflowService.make.pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.mock(VcsDriverRegistry.VcsDriverRegistry)({
                hasAdditionalDrivers,
                detect: () => Effect.succeed(null),
              }),
              Layer.mock(GitVcsDriver.GitVcsDriver)({
                removeWorktree: (input) =>
                  Effect.sync(() => {
                    removed.push(input.path);
                  }),
              }),
              Layer.mock(GitManager.GitManager)({}),
              Layer.succeed(VcsPluginDrivers, {
                installedMarkers: () => [".kite/HEAD"],
              } as unknown as VcsPluginDrivers["Service"]),
            ),
          ),
        );
        const refused = yield* guarded
          .removeWorktree({ cwd: "/bare.git", path: checkout, force: true })
          .pipe(Effect.flip);
        assert.include(refused, { _tag: "VcsUnsupportedOperationError" });
        // Git still removes its own worktree while that plugin is installed.
        yield* guarded.removeWorktree({ cwd: "/bare.git", path: "/worktree" });
      }
      assert.deepEqual(removed, ["/worktree", "/worktree", "/worktree"]);

      // What cleanup found in a VCS plugin's checkout is held by that plugin's driver alone: a
      // folder that is Git's by now, bare or with a work tree, is never handed to Git.
      for (const detected of [null, { kind: GIT_VCS_KIND }]) {
        const routed = yield* GitWorkflowService.make.pipe(
          Effect.provide(
            Layer.mergeAll(
              Layer.mock(VcsDriverRegistry.VcsDriverRegistry)({
                hasAdditionalDrivers: true,
                detect: () => Effect.succeed(detected as never),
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
        const refused = yield* routed
          .removeWorktree({
            cwd: "/bare.git",
            path: "/worktree",
            force: true,
            onlyIfUnchanged: { refName: "feature" },
          })
          .pipe(Effect.flip);
        assert.include(refused.message, "no longer a VCS plugin's checkout");
        // Without the guard, both routes remove Git's worktree as before.
        yield* routed.removeWorktree({ cwd: "/bare.git", path: "/manual", force: true });
      }
      assert.deepEqual(removed.slice(3), ["/manual", "/manual"]);
    }).pipe(Effect.scoped),
  );
});

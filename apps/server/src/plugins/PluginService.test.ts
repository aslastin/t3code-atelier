// @effect-diagnostics nodeBuiltinImport:off - Fixtures edit a fake repository directly.
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import * as PlatformNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { CheckpointRef, VcsDriverKind } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as SqlClient from "effect/sql/SqlClient";

import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as VcsProjectConfig from "../vcs/VcsProjectConfig.ts";
import * as PluginService from "./PluginService.ts";
import { pluginCheckpointsWithPrefixes, REVISION_FILES_MAX } from "./pluginCheckpoints.ts";
import { ProjectStoreV2 } from "../orchestration-v2/ProjectStore.ts";
import { fakeCalls, makeFakeRepository, writeFakeVcsPlugin } from "./testing/fakeVcsPlugin.ts";
import type { FakeVcsPluginOptions } from "./testing/fakeVcsPlugin.ts";
import { VcsPluginDrivers } from "./VcsPluginDrivers.ts";

const KITE = VcsDriverKind.make("kite");
const ref = (name: string) => CheckpointRef.make(`refs/t3/checkpoints/test/${name}`);
/** A rollback stops before rewinding: no restorable checkpoint, or a refusal with its reason. */
const refuses = <E extends { readonly _tag: string }>(verify: Effect.Effect<boolean, E>) =>
  verify.pipe(
    Effect.map((restorable) => !restorable),
    Effect.catchIf(
      (error) => error._tag === "VcsUnsupportedOperationError",
      () => Effect.succeed(true),
    ),
  );

/** A T3 home with the Kite plugin imported, and a Kite repository to run it in. */
const setup = Effect.fn("test.setup")(function* (options: FakeVcsPluginOptions = {}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-plugins-home-" });
  const source = writeFakeVcsPlugin(
    yield* fs.makeTempDirectoryScoped({ prefix: "t3-plugins-source-" }),
    options,
  );
  const repository = makeFakeRepository(
    yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix: "t3-kite-repo-" })),
    { "a.txt": "one\n", "sub/b.txt": "two\n" },
  );
  const context = yield* Layer.build(
    PluginService.layer.pipe(
      Layer.provide(VcsProcess.layer),
      Layer.provideMerge(SqlitePersistence.layerMemory),
      Layer.provide(ServerSettings.ServerSettingsService.layerTest()),
      Layer.provide(ServerConfig.layerTest(home, home)),
    ),
  );
  const plugins = Context.get(context, PluginService.PluginService);
  const drivers = Context.get(context, VcsPluginDrivers);
  const imported = yield* plugins.importFolder(source);
  const driver = (yield* drivers.current).get(KITE);
  // The strategy each checkpoint was taken with, from the fork's table.
  const strategies = Effect.gen(function* () {
    const sql = Context.get(context, SqlClient.SqlClient);
    const rows = yield* sql<{ readonly strategy: string }>`
      SELECT strategy FROM atelier_vcs_plugin_checkpoint_records ORDER BY checkpoint_ref
    `;
    return rows.map((row) => row.strategy);
  });
  const sql = Context.get(context, SqlClient.SqlClient);
  return { plugins, imported, driver, drivers, repository, home, source, path, strategies, sql };
});

const layer = NodeServices.layer;

/**
 * A commit or a pull in Kite: the base moves to `revision`, the old one stays readable, and the
 * checkout gets the same files. `null` deletes a file.
 */
const moveKiteRevision = (
  repository: string,
  revision: string,
  files: Readonly<Record<string, string | null>>,
) => {
  const kite = `${repository}/.kite`;
  const current = NodeFS.existsSync(`${kite}/revision`)
    ? NodeFS.readFileSync(`${kite}/revision`, "utf8")
    : "base-1";
  NodeFS.cpSync(`${kite}/base`, `${kite}/revisions/${current}`, {
    recursive: true,
    verbatimSymlinks: true,
  });
  for (const [file, contents] of Object.entries(files)) {
    for (const root of [`${kite}/base`, repository]) {
      if (contents === null) NodeFS.rmSync(`${root}/${file}`, { recursive: true, force: true });
      else {
        NodeFS.mkdirSync(NodePath.dirname(`${root}/${file}`), { recursive: true });
        NodeFS.writeFileSync(`${root}/${file}`, contents);
      }
    }
  }
  NodeFS.writeFileSync(`${kite}/revision`, revision);
};

/** Completes once `file` exists, woken by the folder's change events rather than a timer. */
const fileAppears = (file: string) =>
  Effect.callback<void>((resume) => {
    // Closed once done too: the finalizer returned below runs only on interruption.
    const done = () => {
      watcher.close();
      resume(Effect.void);
    };
    const watcher = NodeFS.watch(NodePath.dirname(file), () => {
      if (NodeFS.existsSync(file)) done();
    });
    // Created before the watcher started: nothing would wake it.
    if (NodeFS.existsSync(file)) done();
    return Effect.sync(() => watcher.close());
  });

const buildPlugins = (home: string) =>
  Layer.build(
    PluginService.layer.pipe(
      Layer.provide(VcsProcess.layer),
      Layer.provideMerge(SqlitePersistence.layerMemory),
      Layer.provide(ServerSettings.ServerSettingsService.layerTest()),
      Layer.provide(ServerConfig.layerTest(home, home)),
    ),
  );

it.live("puts back a plugin an interrupted reimport had set aside", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-plugins-home-" });
    writeFakeVcsPlugin(`${home}/plugins/.previous-1234`);
    NodeFS.mkdirSync(`${home}/plugins/.import-5678`, { recursive: true });
    const plugins = Context.get(yield* buildPlugins(home), PluginService.PluginService);
    assert.deepStrictEqual(
      (yield* plugins.list).plugins.map((plugin) => plugin.id),
      ["kite"],
    );
    assert.isFalse(NodeFS.existsSync(`${home}/plugins/.import-5678`));
  }).pipe(Effect.provide(layer), Effect.scoped),
);

it.live("puts back a set-aside plugin whose manifest no longer reads", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-plugins-home-" });
    const aside = `${home}/plugins/.previous-kite.0f8fad5b-d9cb-469f-a165-70867728950e`;
    writeFakeVcsPlugin(aside);
    NodeFS.writeFileSync(`${aside}/plugin.json`, "{");
    yield* buildPlugins(home);
    assert.isTrue(NodeFS.existsSync(`${home}/plugins/kite/bin/kite.mjs`));
  }).pipe(Effect.provide(layer), Effect.scoped),
);

it.live("refuses an import whose check grows the copy past the limits", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-plugins-home-" });
    const source = writeFakeVcsPlugin(
      yield* fs.makeTempDirectoryScoped({ prefix: "t3-plugins-source-" }),
    );
    NodeFS.writeFileSync(`${source}/grow-on-check`, "");
    const plugins = Context.get(yield* buildPlugins(home), PluginService.PluginService);
    const refused = yield* plugins.importFolder(source).pipe(Effect.flip);
    assert.include(refused.detail, "too large");
    assert.isFalse(NodeFS.existsSync(`${home}/plugins/kite`));
  }).pipe(Effect.provide(layer), Effect.scoped),
);

it.live("installs the manifest its one check approved", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-plugins-home-" });
    const source = writeFakeVcsPlugin(
      yield* fs.makeTempDirectoryScoped({ prefix: "t3-plugins-source-" }),
    );
    NodeFS.writeFileSync(`${source}/checks.log`, "");
    const plugins = Context.get(yield* buildPlugins(home), PluginService.PluginService);
    yield* plugins.importFolder(source);
    assert.strictEqual(NodeFS.readFileSync(`${home}/plugins/kite/checks.log`, "utf8"), "check\n");

    NodeFS.writeFileSync(`${source}/rewrite-on-check`, "");
    const refused = yield* plugins.importFolder(source).pipe(Effect.flip);
    assert.include(refused.detail, "changed while it was checked");
    assert.notInclude(NodeFS.readFileSync(`${home}/plugins/kite/plugin.json`, "utf8"), "Rewritten");
    // A field only the plugin reads counts too.
    NodeFS.writeFileSync(`${source}/rewrite-on-check`, "extra");
    const extra = yield* plugins.importFolder(source).pipe(Effect.flip);
    assert.include(extra.detail, "changed while it was checked");
    // A check that deletes a file the manifest names leaves the installed copy in place.
    NodeFS.rmSync(`${source}/rewrite-on-check`);
    NodeFS.writeFileSync(`${source}/remove-icon-on-check`, "");
    const iconless = yield* plugins.importFolder(source).pipe(Effect.flip);
    assert.include(iconless.detail, "icon:");
    assert.isTrue(NodeFS.existsSync(`${home}/plugins/kite/icon.svg`));
  }).pipe(Effect.provide(layer), Effect.scoped),
);

it.live("keeps a plugin turned off while its startup check was still running", () =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const home = yield* fs.makeTempDirectoryScoped({ prefix: "t3-plugins-home-" });
    const installed = writeFakeVcsPlugin(`${home}/plugins/kite`);
    NodeFS.writeFileSync(`${installed}/hold-check`, "");
    const context = yield* Layer.build(
      PluginService.layer.pipe(
        Layer.provide(VcsProcess.layer),
        Layer.provideMerge(SqlitePersistence.layerMemory),
        Layer.provide(ServerSettings.ServerSettingsService.layerTest()),
        Layer.provide(ServerConfig.layerTest(home, home)),
      ),
    );
    const plugins = Context.get(context, PluginService.PluginService);
    // Turned off only once the check is running, so the test sees the race it is about.
    yield* fileAppears(`${installed}/check-started`);
    yield* plugins.setEnabled("kite", false);
    NodeFS.writeFileSync(`${installed}/release-check`, "");
    yield* Context.get(context, VcsPluginDrivers).current;
    const listed = yield* plugins.list;
    assert.strictEqual(listed.plugins[0]?.status, "disabled");
  }).pipe(Effect.provide(layer), Effect.scoped),
);

describe("PluginService", () => {
  it.live("imports a plugin, checks it, and serves its driver", () =>
    Effect.gen(function* () {
      const { imported, driver, drivers, home, plugins, source, path } = yield* setup();
      const [summary] = imported.plugins;
      assert.strictEqual(summary?.status, "available");
      assert.strictEqual(summary?.version, "1.2.3");
      // No `checkpoints` field: every strategy the commands allow, native first.
      assert.deepStrictEqual(summary?.checkpoints, ["native", "changed-files"]);
      assert.include(summary?.iconSvg ?? "", "<svg");
      assert.isTrue(NodeFS.existsSync(`${home}/plugins/kite/plugin.json`));
      assert.isDefined(driver);
      // Commands that run without the server read the installed markers alone.
      const offline = yield* VcsPluginDrivers.pipe(
        Effect.provide(
          PluginService.layerInstalledMarkers.pipe(
            Layer.provide(ServerConfig.layerTest(home, home)),
          ),
        ),
      );
      assert.deepStrictEqual(offline.installedMarkers(), [".kite/HEAD"]);
      assert.deepStrictEqual(offline.available(), []);
      // An installed copy that stops validating still guards its checkouts from walks and Git.
      const script = `${home}/plugins/kite/bin/kite.mjs`;
      const kept = NodeFS.readFileSync(script);
      NodeFS.rmSync(script);
      const broken = yield* plugins.recheck("kite");
      assert.strictEqual(broken.plugins[0]?.status, "invalid");
      assert.deepStrictEqual(drivers.installedMarkers(), [".kite/HEAD"]);
      const offlineBroken = yield* VcsPluginDrivers.pipe(
        Effect.provide(
          PluginService.layerInstalledMarkers.pipe(
            Layer.provide(ServerConfig.layerTest(home, home)),
          ),
        ),
      );
      assert.deepStrictEqual(offlineBroken.installedMarkers(), [".kite/HEAD"]);
      NodeFS.writeFileSync(script, kept, { mode: 0o755 });
      // Nor does one whose manifest no longer parses: its last valid markers are remembered.
      const manifestPath = `${home}/plugins/kite/plugin.json`;
      const manifestText = NodeFS.readFileSync(manifestPath, "utf8");
      NodeFS.writeFileSync(manifestPath, "{");
      yield* plugins.recheck("kite");
      assert.deepStrictEqual(drivers.installedMarkers(), [".kite/HEAD"]);
      const offlineUnparsed = yield* VcsPluginDrivers.pipe(
        Effect.provide(
          PluginService.layerInstalledMarkers.pipe(
            Layer.provide(ServerConfig.layerTest(home, home)),
          ),
        ),
      );
      assert.deepStrictEqual(offlineUnparsed.installedMarkers(), [".kite/HEAD"]);
      NodeFS.writeFileSync(manifestPath, manifestText);
      yield* plugins.recheck("kite");
      // Nor when that file could not be written: the running server keeps what it guarded.
      const knownFile = `${home}/plugins/.markers.json`;
      NodeFS.rmSync(knownFile);
      NodeFS.mkdirSync(knownFile);
      yield* plugins.recheck("kite");
      NodeFS.writeFileSync(manifestPath, "{");
      yield* plugins.recheck("kite");
      assert.deepStrictEqual(drivers.installedMarkers(), [".kite/HEAD"]);
      NodeFS.rmSync(knownFile, { recursive: true });
      NodeFS.writeFileSync(manifestPath, manifestText);
      yield* plugins.recheck("kite");
      // An id that names an object property is a plugin like any other.
      yield* plugins.importFolder(
        writeFakeVcsPlugin(NodeFS.mkdtempSync(`${NodeOS.tmpdir()}/t3-constructor-plugin-`), {
          id: "constructor",
          extraManifest: { detect: { markers: [".ctor/HEAD"] } },
        }),
      );
      assert.include(drivers.installedMarkers(), ".ctor/HEAD");
      yield* plugins.remove("constructor");
      // A valid manifest that changes its markers guards only the new ones.
      const changed = JSON.parse(manifestText) as { detect: { markers: Array<string> } };
      changed.detect.markers = [".kite/STORE"];
      NodeFS.writeFileSync(manifestPath, JSON.stringify(changed));
      yield* plugins.recheck("kite");
      assert.deepStrictEqual(drivers.installedMarkers(), [".kite/STORE"]);
      const offlineChanged = yield* VcsPluginDrivers.pipe(
        Effect.provide(
          PluginService.layerInstalledMarkers.pipe(
            Layer.provide(ServerConfig.layerTest(home, home)),
          ),
        ),
      );
      assert.deepStrictEqual(offlineChanged.installedMarkers(), [".kite/STORE"]);
      NodeFS.writeFileSync(manifestPath, manifestText);
      yield* plugins.recheck("kite");
      // A manifest the server refuses, such as one whose id no longer matches its folder, is
      // refused offline too: the markers it last guarded stay.
      NodeFS.writeFileSync(
        manifestPath,
        JSON.stringify({ ...changed, id: "renamed", detect: { markers: [".kite/STORE"] } }),
      );
      const offlineRenamed = yield* VcsPluginDrivers.pipe(
        Effect.provide(
          PluginService.layerInstalledMarkers.pipe(
            Layer.provide(ServerConfig.layerTest(home, home)),
          ),
        ),
      );
      assert.sameMembers([...offlineRenamed.installedMarkers()], [".kite/STORE", ".kite/HEAD"]);
      NodeFS.writeFileSync(manifestPath, manifestText);

      // Disable and Remove are the way back out.
      const disabled = yield* plugins.setEnabled("kite", false);
      assert.strictEqual(disabled.plugins[0]?.status, "disabled");
      const removed = yield* plugins.remove("kite");
      assert.deepStrictEqual(removed.plugins, []);
      assert.isFalse(NodeFS.existsSync(`${home}/plugins/kite`));

      // A path from the folder browser can start at the home folder.
      const fromHome = yield* plugins
        .importFolder(`~/${path.basename(source)}`)
        .pipe(Effect.provideService(HostProcess.HomeDirectory, path.dirname(source)));
      assert.strictEqual(fromHome.plugins[0]?.id, "kite");
    }).pipe(Effect.provide(layer), Effect.scoped),
  );

  it.live("names the projects in a subfolder that native snapshots leave without checkpoints", () =>
    Effect.gen(function* () {
      const { plugins, drivers, repository } = yield* setup({ checkpoints: ["native"] });
      NodeFS.mkdirSync(`${repository}/sub`, { recursive: true });
      // A Git repository inside the Kite one is Git's, and gets Git's checkpoints.
      NodeFS.mkdirSync(`${repository}/nested`, { recursive: true });
      NodeChildProcess.execFileSync("git", ["init", "-q"], { cwd: `${repository}/nested` });
      const registry = yield* VcsDriverRegistry.make.pipe(
        Effect.provideService(VcsPluginDrivers, drivers),
        Effect.provide(
          Layer.mergeAll(VcsProjectConfig.layer, VcsProcess.layer, PlatformNodeCrypto.layer),
        ),
      );
      const project = (
        projectId: string,
        workspaceRoot: string,
        archivedAt: string | null = null,
      ) => ({ projectId, title: projectId, workspaceRoot, archivedAt }) as never;
      const listed = yield* plugins.list.pipe(
        Effect.provideService(ProjectStoreV2, {
          list: () =>
            Effect.succeed([
              project("root", repository),
              project("sub", `${repository}/sub`),
              project("archived", `${repository}/sub`, "2026-01-01T00:00:00.000Z"),
              project("elsewhere", NodeOS.tmpdir()),
              project("nested", `${repository}/nested`),
            ]),
        } as never),
        Effect.provideService(VcsDriverRegistry.VcsDriverRegistry, registry),
      );
      assert.deepStrictEqual(listed.plugins[0]?.uncheckpointedProjects, [
        { projectId: "sub", title: "sub" },
      ]);
    }).pipe(Effect.provide(layer), Effect.scoped),
  );

  it.live("marks a plugin unavailable when its check reports problems", () =>
    Effect.gen(function* () {
      const { imported, driver, home, plugins } = yield* setup({
        problem: "Sign in with kite login.",
      });
      assert.strictEqual(imported.plugins[0]?.status, "unavailable");
      assert.deepStrictEqual(imported.plugins[0]?.problems, ["Sign in with kite login."]);
      // Its repositories stay undetected.
      assert.isUndefined(driver);

      // A problem the check left blank still says why the plugin is unavailable.
      NodeFS.writeFileSync(`${home}/plugins/kite/problems.txt`, "");
      const rechecked = yield* plugins.recheck("kite");
      assert.strictEqual(rechecked.plugins[0]?.status, "unavailable");
      assert.deepStrictEqual(rechecked.plugins[0]?.problems, [
        "The plugin's check reported a problem without describing it.",
      ]);
    }).pipe(Effect.provide(layer), Effect.scoped),
  );

  it.live("refuses a manifest whose command or icon is not in the plugin folder", () =>
    Effect.gen(function* () {
      const error = yield* setup({
        extraManifest: { check: ["./../outside.mjs"] },
      }).pipe(Effect.flip);
      assert.strictEqual(error._tag, "PluginError");
      assert.include(error.message, "check:");
      // So is an icon it names that is not there.
      const icon = yield* setup({ extraManifest: { icon: "missing.svg" } }).pipe(Effect.flip);
      assert.include(icon.message, "icon: missing.svg");
      // And one cut off before its end, which would draw nothing.
      const { plugins } = yield* setup();
      const cut = writeFakeVcsPlugin(NodeFS.mkdtempSync(`${NodeOS.tmpdir()}/t3-cut-icon-`), {
        id: "cut",
      });
      for (const svg of [
        "<svg><path",
        '<svg><svg><circle r="3"/></svg>',
        '<svg xmlns="http://www.w3.org/2000/svg"><g></svg>',
        '<svg><g a="</svg>',
        '<svg width="1" width="2"></svg>',
        '<svg viewBox="0 0 16 16"><path d="M1 1"></svg>',
      ]) {
        NodeFS.writeFileSync(`${cut}/icon.svg`, svg);
        const cutIcon = yield* plugins.importFolder(cut).pipe(Effect.flip);
        assert.include(cutIcon.message, "icon: icon.svg", svg);
      }
      // A comment after the document is still a whole icon, as is `=` inside a value.
      NodeFS.writeFileSync(
        `${cut}/icon.svg`,
        '<svg xmlns="http://www.w3.org/2000/svg" aria-label="x=1 x=2"><circle r="3"/></svg>\n<!-- license -->\n',
      );
      yield* plugins.importFolder(cut);
    }).pipe(Effect.provide(layer), Effect.scoped),
  );

  it.live("shows output that breaks the contract as the plugin's last error", () =>
    Effect.gen(function* () {
      const { driver, repository, plugins } = yield* setup({ statusCommand: "bad-status" });
      const failure = yield* driver!.workflow!.status!({ cwd: repository }).pipe(Effect.flip);
      assert.strictEqual(failure.vcs, KITE);
      const listed = yield* plugins.list;
      assert.strictEqual(listed.plugins[0]?.lastError?.operation, "status");
      assert.include(listed.plugins[0]?.lastError?.message ?? "", "t3-plugin/1");
    }).pipe(Effect.provide(layer), Effect.scoped),
  );
});

describe("ManifestVcsDriver", () => {
  it.live("detects by marker and reads status", () =>
    Effect.gen(function* () {
      const { driver, repository } = yield* setup();
      NodeFS.writeFileSync(`${repository}/a.txt`, "changed\n");
      NodeFS.writeFileSync(`${repository}/new.txt`, "new\n");
      // A name can start with a space; it is a different file from the trimmed one.
      NodeFS.writeFileSync(`${repository}/ lead.txt`, "lead\n");
      const identity = yield* driver!.detectRepository(`${repository}/sub`);
      assert.strictEqual(identity?.rootPath, repository);
      // An alias inside this repository that points into another belongs to the other one.
      const other = makeFakeRepository(
        NodeFS.realpathSync(NodeFS.mkdtempSync(`${NodeOS.tmpdir()}/t3-kite-other-`)),
        { "sub/c.txt": "three\n" },
      );
      NodeFS.symlinkSync(`${other}/sub`, `${repository}/link`);
      assert.strictEqual((yield* driver!.detectRepository(`${repository}/link`))?.rootPath, other);
      NodeFS.rmSync(`${repository}/link`);
      // An alias whose own parents have no marker still finds the repository it points into.
      const alias = `${NodeFS.mkdtempSync(`${NodeOS.tmpdir()}/t3-kite-alias-`)}/sub`;
      NodeFS.symlinkSync(`${repository}/sub`, alias);
      assert.strictEqual(
        (yield* driver!.detectRepository(alias))?.rootPath,
        NodeFS.realpathSync(repository),
      );
      const status = yield* driver!.workflow!.status!({ cwd: `${repository}/sub` });
      assert.strictEqual(status.refName, "main");
      assert.deepStrictEqual(
        status.workingTree.files.map((file) => [file.path, file.untracked === true]),
        [
          [" lead.txt", true],
          ["a.txt", false],
          ["new.txt", true],
        ],
      );
      assert.isTrue(status.hasWorkingTreeChanges);
      const calls = fakeCalls(repository).length;
      assert.strictEqual(yield* driver!.workflow!.readHead!({ cwd: `${repository}/sub` }), "main");
      assert.deepStrictEqual(fakeCalls(repository).slice(calls), ["head"]);
      assert.include(
        yield* driver!.workflow!.workingDiff!({ cwd: repository }),
        "diff --git a/a.txt b/a.txt",
      );
      // A diff that takes no file list prints every change; only the selected ones are kept.
      const selected = yield* driver!.workflow!.workingDiff!({
        cwd: repository,
        filePaths: ["new.txt"],
      });
      assert.include(selected, "new.txt");
      assert.notInclude(selected, "a/a.txt");
      // A header that splits two ways, `a/dir b/file.txt b/dir b/file.txt`, is read whole.
      NodeFS.writeFileSync(`${repository}/dir`, "one\n");
      NodeFS.mkdirSync(`${repository}/dir b`);
      NodeFS.writeFileSync(`${repository}/dir b/file.txt`, "two\n");
      const onlyDir = yield* driver!.workflow!.workingDiff!({
        cwd: repository,
        filePaths: ["dir"],
      });
      assert.include(onlyDir, "+one");
      assert.notInclude(onlyDir, "+two");

      // One path per line: a name with a line break cannot be listed for the plugin.
      const ambiguous = yield* driver!.workflow!.commit!({
        cwd: repository,
        commitMessage: "Nothing",
        filePaths: ["a\nb"],
      }).pipe(Effect.flip);
      assert.include(ambiguous.message, "line break");

      const committed = yield* driver!.workflow!.commit!({
        cwd: `${repository}/sub`,
        commitMessage: "Change a\n\nBody",
      });
      assert.deepStrictEqual(committed, {
        status: "created",
        commitSha: "kite-1",
        subject: "Change a",
      });
      const after = yield* driver!.workflow!.status!({ cwd: repository });
      assert.isFalse(after.hasWorkingTreeChanges);
      assert.deepStrictEqual(yield* driver!.workflow!.recentCommitSubjects!({ cwd: repository }), [
        "Change a",
      ]);
      assert.isTrue(driver!.capabilities?.supportsCreateBranch);
      yield* driver!.workflow!.createBranch!({ cwd: repository, refName: "feature/next" });
      assert.strictEqual(
        (yield* driver!.workflow!.status!({ cwd: repository })).refName,
        "feature/next",
      );
      assert.strictEqual(yield* driver!.workflow!.readHead!({ cwd: repository }), "feature/next");
      NodeFS.writeFileSync(`${repository}/.kite/HEAD`, "");
      assert.isNull(yield* driver!.workflow!.readHead!({ cwd: repository }));
    }).pipe(Effect.provide(layer), Effect.scoped),
  );

  it.live("takes any output from commit, push and pull, and shows why a push failed", () =>
    Effect.gen(function* () {
      const { driver, repository, plugins } = yield* setup();
      const workflow = driver!.workflow!;
      NodeFS.writeFileSync(`${repository}/a.txt`, "changed\n");
      NodeFS.writeFileSync(`${repository}/.kite/plain-commit`, "");
      assert.deepStrictEqual(
        yield* workflow.commit!({ cwd: repository, commitMessage: "Change a" }),
        { status: "created" },
      );
      assert.deepStrictEqual(yield* workflow.push!({ cwd: repository }), { status: "pushed" });
      // Nothing printed: pulled, onto the ref status reports.
      assert.deepStrictEqual(yield* workflow.pull!({ cwd: repository }), {
        status: "pulled",
        refName: "main",
        upstreamRef: null,
      });

      // The reason is the last line the command wrote to stderr.
      NodeFS.writeFileSync(`${repository}/.kite/reject-push`, "");
      const rejected = yield* workflow.push!({ cwd: repository }).pipe(Effect.flip);
      assert.include(rejected.message, "Kite rejected the push: sign in with kite login");
      assert.notInclude(rejected.message, "Connecting");
      const listed = yield* plugins.list;
      assert.include(
        listed.plugins[0]?.lastError?.message ?? "",
        "Kite rejected the push: sign in with kite login",
      );
    }).pipe(Effect.provide(layer), Effect.scoped),
  );

  it.live("serves the diff panel's uncommitted, branch and commit views", () =>
    Effect.gen(function* () {
      const { driver, repository } = yield* setup();
      const review = driver!.review!;
      assert.deepStrictEqual(driver!.capabilities?.reviewSources, [
        "working-tree",
        "branch-range",
        "commit",
      ]);
      assert.isTrue(driver!.capabilities?.supportsReviewDiff);
      NodeFS.writeFileSync(`${repository}/a.txt`, "changed\n");
      yield* driver!.workflow!.commit!({ cwd: repository, commitMessage: "Change a" });
      NodeFS.writeFileSync(`${repository}/new.txt`, "new\n");

      // Without a base, the default branch; file lists come with the patches deferred.
      const preview = yield* review.getDiffPreview({ cwd: repository, metadataOnly: true });
      assert.deepStrictEqual(
        preview.sources.map((source) => [
          source.kind,
          source.baseRef,
          source.diff,
          source.patchesDeferred,
          source.files?.map((file) => [file.path, file.changeType, file.additions]),
        ]),
        [
          ["working-tree", null, "", true, [["new.txt", "new", 1]]],
          [
            "branch-range",
            "main",
            "",
            true,
            [
              ["a.txt", "change", 1],
              ["new.txt", "new", 1],
            ],
          ],
        ],
      );
      // A file's patch comes from the one its view just read, not from another run.
      const runs = fakeCalls(repository).length;
      const file = yield* review.getDiffPreview({
        cwd: repository,
        baseRef: "main",
        file: { path: "a.txt", previousPath: null, sourceKind: "branch-range" },
      });
      assert.include(file.sources[0]!.diff, "+changed");
      assert.notInclude(file.sources[0]!.diff, "new.txt");
      assert.strictEqual(fakeCalls(repository).length, runs);
      assert.include(fakeCalls(repository), "branch-diff main false");

      const commits = yield* review.getBranchCommits({ cwd: repository });
      assert.deepStrictEqual(
        commits.commits.map((commit) => [commit.sha, commit.subject, commit.committedAt]),
        [["kite-1", "Change a", "2026-01-01T00:00:00.000Z"]],
      );
      assert.include(fakeCalls(repository), "commit-list main");
      const commit = yield* review.getDiffPreview({ cwd: repository, commitSha: "kite-1" });
      assert.strictEqual(commit.sources[0]?.headRef, "kite-1");
      assert.include(commit.sources[0]!.diff, "+changed");
      assert.notInclude(commit.sources[0]!.diff, "new.txt");

      // Ignore whitespace reaches the plugin, which leaves out a file only reindented.
      NodeFS.writeFileSync(`${repository}/sub/b.txt`, "  two\n");
      const spaced = (ignoreWhitespace: boolean) =>
        review
          .getDiffPreview({ cwd: repository, sourceKind: "working-tree", ignoreWhitespace })
          .pipe(Effect.map((result) => result.sources[0]?.files?.map((entry) => entry.path)));
      assert.deepStrictEqual(yield* spaced(false), ["new.txt", "sub/b.txt"]);
      assert.deepStrictEqual(yield* spaced(true), ["new.txt"]);

      // The whole file around a change: from each view's own base, then the checkout or commit.
      assert.deepStrictEqual(driver!.capabilities?.expandableReviewSources, [
        "working-tree",
        "branch-range",
        "commit",
      ]);
      assert.strictEqual(commit.sources[0]?.baseRef, "kite-0");
      const contents = (
        sourceKind: "working-tree" | "branch-range" | "commit",
        newPath: string,
        refs: { baseRef: string | null; headRef: string | null } = {
          baseRef: null,
          headRef: null,
        },
        changeType: "change" | "new" = "change",
      ) =>
        review.getDiffFileContents({
          cwd: repository,
          sourceKind,
          changeType,
          ...refs,
          oldPath: newPath,
          newPath,
        });
      assert.deepStrictEqual(
        yield* contents("commit", "a.txt", { baseRef: "kite-0", headRef: "kite-1" }),
        { oldContents: "one\n", newContents: "changed\n" },
      );
      assert.deepStrictEqual(yield* contents("branch-range", "a.txt"), {
        oldContents: "one\n",
        newContents: "changed\n",
      });
      assert.deepStrictEqual(yield* contents("working-tree", "sub/b.txt"), {
        oldContents: "two\n",
        newContents: "  two\n",
      });
      assert.deepStrictEqual(yield* contents("working-tree", "new.txt", undefined, "new"), {
        oldContents: "",
        newContents: "new\n",
      });
      const escaped = yield* contents("working-tree", "../outside.txt", undefined, "new").pipe(
        Effect.flip,
      );
      assert.include(escaped.message, "outside the repository");
      // A link reads as its target's path and a byte order mark stays, as at a revision.
      NodeFS.symlinkSync("a.txt", `${repository}/link`);
      NodeFS.writeFileSync(`${repository}/bom.txt`, "\uFEFFfirst\n");
      assert.strictEqual(
        (yield* contents("working-tree", "link", undefined, "new")).newContents,
        "a.txt",
      );
      assert.strictEqual(
        (yield* contents("working-tree", "bom.txt", undefined, "new")).newContents,
        "\uFEFFfirst\n",
      );
      // A path a plugin CLI could take for an option never reaches readFile.
      const optionPath = yield* contents("commit", "-x", {
        baseRef: "kite-0",
        headRef: "kite-1",
      }).pipe(Effect.flip);
      assert.include(optionPath.message, "Cannot read '-x'");

      // A plugin CLI could take a value that starts with a dash for one of its options.
      const optionLike = yield* review
        .getDiffPreview({ cwd: repository, baseRef: "--output=x", sourceKind: "branch-range" })
        .pipe(Effect.flip);
      assert.include(optionLike.message, 'cannot start with "-"');
    }).pipe(Effect.provide(layer), Effect.scoped),
  );

  it.live("lists for search what status lists and what the branch's commits changed", () =>
    Effect.gen(function* () {
      const { driver, repository } = yield* setup();
      const sorted = (changes: { readonly paths: ReadonlyArray<string> }) =>
        [...changes.paths].toSorted();
      NodeFS.writeFileSync(`${repository}/new.txt`, "new\n");
      NodeFS.rmSync(`${repository}/sub/b.txt`);
      const before = yield* driver!.listLocalChanges!(`${repository}/sub`);
      assert.strictEqual(before.root, repository);
      assert.deepStrictEqual(sorted(before), ["new.txt"]);
      assert.isTrue(before.includesCommits);
      NodeFS.writeFileSync(`${repository}/a.txt`, "changed\n");
      NodeFS.writeFileSync(`${repository}/sub/b.txt`, "two\n");
      yield* driver!.workflow!.commit!({ cwd: repository, commitMessage: "Add new" });
      NodeFS.writeFileSync(`${repository}/sub/b.txt`, "edited\n");
      // Committed on the branch, the new file is still listed, from the commits since the base.
      assert.deepStrictEqual(sorted(yield* driver!.listLocalChanges!(repository)), [
        "a.txt",
        "new.txt",
        "sub/b.txt",
      ]);

      // Without findMergeBase, only the working copy's edits.
      const bare = yield* setup({ omitCommands: ["findMergeBase"] });
      NodeFS.writeFileSync(`${bare.repository}/a.txt`, "changed\n");
      yield* bare.driver!.workflow!.commit!({ cwd: bare.repository, commitMessage: "Change a" });
      NodeFS.writeFileSync(`${bare.repository}/new.txt`, "new\n");
      const local = yield* bare.driver!.listLocalChanges!(bare.repository);
      assert.deepStrictEqual(sorted(local), ["new.txt"]);
      assert.isFalse(local.includesCommits);
      // Without listChangedFiles, what status lists, a new folder as one entry as Kite reports
      // it, and the commits since the base from status's revision.
      const plain = yield* setup({ omitCommands: ["listChangedFiles"] });
      NodeFS.writeFileSync(`${plain.repository}/sub/b.txt`, "edited\n");
      yield* plain.driver!.workflow!.commit!({ cwd: plain.repository, commitMessage: "Edit b" });
      NodeFS.mkdirSync(`${plain.repository}/fresh`);
      NodeFS.writeFileSync(`${plain.repository}/fresh/c.txt`, "c\n");
      NodeFS.rmSync(`${plain.repository}/a.txt`);
      const fromStatus = yield* plain.driver!.listLocalChanges!(plain.repository);
      // A deleted path stays listed here; search drops it when it is not on disk.
      assert.deepStrictEqual(sorted(fromStatus), ["a.txt", "fresh", "sub/b.txt"]);
      assert.isTrue(fromStatus.includesCommits);
    }).pipe(Effect.provide(layer), Effect.scoped),
  );

  it.live("offers only the diff panel views a plugin has commands for", () =>
    Effect.gen(function* () {
      const { driver, repository } = yield* setup({
        extraManifest: {
          commands: { status: ["./bin/kite.mjs", "status"], diff: ["./bin/kite.mjs", "diff"] },
        },
      });
      assert.deepStrictEqual(driver!.capabilities?.reviewSources, ["working-tree"]);
      // Older clients read this flag as every view.
      assert.isFalse(driver!.capabilities?.supportsReviewDiff);
      NodeFS.writeFileSync(`${repository}/a.txt`, "changed\n");
      const preview = yield* driver!.review!.getDiffPreview({ cwd: repository });
      assert.deepStrictEqual(
        preview.sources.map((source) => source.kind),
        ["working-tree"],
      );
      assert.include(preview.sources[0]!.diff, "+changed");
      const branch = yield* driver!
        .review!.getDiffPreview({ cwd: repository, sourceKind: "branch-range" })
        .pipe(Effect.flip);
      assert.include(branch.message, "no command for the branch view");
      // Without readFile, the unchanged lines around a change cannot be read.
      assert.deepStrictEqual(driver!.capabilities?.expandableReviewSources, []);
      const expand = yield* driver!
        .review!.getDiffFileContents({
          cwd: repository,
          sourceKind: "working-tree",
          changeType: "change",
          baseRef: null,
          headRef: null,
          oldPath: "a.txt",
          newPath: "a.txt",
        })
        .pipe(Effect.flip);
      assert.include(expand.message, "cannot show the unchanged lines");

      const bare = yield* setup({
        extraManifest: { commands: { status: ["./bin/kite.mjs", "status"] } },
      });
      assert.isUndefined(bare.driver!.review);
      assert.isFalse(bare.driver!.capabilities?.supportsReviewDiff);
      // A base comes from listRefs, so the branch view needs it too.
      const unlisted = yield* setup({
        extraManifest: {
          commands: {
            status: ["./bin/kite.mjs", "status"],
            diffBranch: ["./bin/kite.mjs", "branch-diff", "{baseRef}"],
          },
        },
      });
      assert.deepStrictEqual(unlisted.driver!.capabilities?.reviewSources, []);
      // Commits are listed from the base picked in Changes, so they need its command too.
      const commitsOnly = yield* setup({
        extraManifest: {
          commands: {
            status: ["./bin/kite.mjs", "status"],
            listRefs: ["./bin/kite.mjs", "refs"],
            listCommits: ["./bin/kite.mjs", "commit-list", "{baseRef}"],
            diffCommit: ["./bin/kite.mjs", "commit-diff", "{revision}"],
          },
        },
      });
      assert.deepStrictEqual(commitsOnly.driver!.capabilities?.reviewSources, []);
    }).pipe(Effect.provide(layer), Effect.scoped),
  );

  it.live(
    "runs a diff that names {pathsFile} with an empty file for every change, none for no files",
    () =>
      Effect.gen(function* () {
        const { driver, repository } = yield* setup({
          extraManifest: {
            commands: {
              status: ["./bin/kite.mjs", "status"],
              diff: ["./bin/kite.mjs", "diff", "{pathsFile}"],
            },
          },
        });
        NodeFS.writeFileSync(`${repository}/a.txt`, "changed\n");
        const patch = yield* driver!.workflow!.workingDiff!({ cwd: repository });
        assert.include(patch, "+changed");
        assert.strictEqual(
          yield* driver!.workflow!.workingDiff!({ cwd: repository, filePaths: [] }),
          "",
        );
      }).pipe(Effect.provide(layer), Effect.scoped),
  );

  it.live("shares one ref list between the picker's searches and pages and the diff panel", () =>
    Effect.gen(function* () {
      const { driver, repository } = yield* setup();
      const workflow = driver!.workflow!;
      const listReads = () =>
        fakeCalls(repository).filter((call) => call === "refs" || call === "worktree-list");
      const names = (input: Omit<Parameters<NonNullable<typeof workflow.listRefs>>[0], "cwd">) =>
        Effect.map(workflow.listRefs!({ cwd: repository, ...input }), (listed) =>
          listed.refs.map((ref) => ref.name),
        );
      NodeFS.writeFileSync(
        `${repository}/.kite/refs.json`,
        JSON.stringify(["feature/a", "feature/b", "fix/c"]),
      );
      assert.deepStrictEqual(yield* names({ limit: 2 }), ["main", "feature/a"]);
      assert.sameMembers(listReads(), ["refs", "worktree-list"]);

      // A search, the next page and the diff panel's default base run no command of their own.
      assert.deepStrictEqual(yield* names({ query: "feature" }), ["feature/a", "feature/b"]);
      assert.deepStrictEqual(yield* names({ limit: 2, cursor: 2 }), ["feature/b", "fix/c"]);
      const preview = yield* driver!.review!.getDiffPreview({
        cwd: repository,
        sourceKind: "branch-range",
        metadataOnly: true,
      });
      assert.strictEqual(preview.sources[0]?.baseRef, "main");
      assert.lengthOf(listReads(), 2);

      // A branch made outside T3 Code is not in the shared list, but checks that decide what to
      // change read afresh.
      NodeFS.writeFileSync(
        `${repository}/.kite/refs.json`,
        JSON.stringify(["feature/a", "feature/b", "fix/c", "outside"]),
      );
      assert.notInclude(yield* names({}), "outside");
      assert.include(yield* names({ live: true }), "outside");
      assert.lengthOf(listReads(), 4);
      // Another spelling of the folder shares its list.
      assert.notInclude(
        yield* Effect.map(workflow.listRefs!({ cwd: `${repository}/.` }), (listed) =>
          listed.refs.map((ref) => ref.name),
        ),
        "outside",
      );
      assert.lengthOf(listReads(), 4);
      // One made in T3 Code shows at once.
      yield* workflow.createBranch!({ cwd: repository, refName: "made-here" });
      assert.include(yield* names({ query: "made" }), "made-here");
    }).pipe(Effect.provide(layer), Effect.scoped),
  );

  it.live("renames a branch, picking a free name as Git does", () =>
    Effect.gen(function* () {
      const { driver, repository } = yield* setup();
      const workflow = driver!.workflow!;
      yield* workflow.createBranch!({ cwd: repository, refName: "t3/1234abcd" });
      NodeFS.writeFileSync(
        `${repository}/.kite/refs.json`,
        JSON.stringify(["t3/1234abcd", "fix-parser"]),
      );
      const renamed = yield* workflow.renameBranch!({
        cwd: repository,
        oldBranch: "t3/1234abcd",
        newBranch: "fix-parser",
      });
      assert.strictEqual(renamed.branch, "fix-parser-1");
      assert.strictEqual(
        NodeFS.readFileSync(`${repository}/.kite/HEAD`, "utf8").trim(),
        "fix-parser-1",
      );
    }).pipe(Effect.provide(layer), Effect.scoped),
  );

  it.live(
    "fetches a worktree's base, remote branches by prefix, and the remote through the plugin",
    () =>
      Effect.gen(function* () {
        const { driver, repository } = yield* setup();
        const workflow = driver!.workflow!;
        assert.isTrue(driver!.capabilities?.supportsFetchBase);
        const fetched = yield* workflow.fetchWorktreeBase!({
          cwd: repository,
          refName: "main",
        });
        assert.deepStrictEqual(fetched, { baseRef: "main" });
        assert.include(fakeCalls(repository), "fetch-base main");

        NodeFS.writeFileSync(
          `${repository}/.kite/server.json`,
          JSON.stringify(["users/alice/fix", "users/alice/old", "users/bob/docs", "release/1.0"]),
        );
        const remoteRefs = Effect.map(
          workflow.listRefs!({ cwd: repository, refKind: "remote" }),
          (result) => result.refs.map((ref) => ref.name),
        );
        assert.isTrue(driver!.capabilities?.supportsFetchRefs);
        assert.isTrue(driver!.capabilities?.supportsForgetRefs);
        // A fetch reports the branches it brought, so they can be forgotten again.
        assert.deepStrictEqual(
          yield* workflow.fetchRefs!({ cwd: `${repository}/sub`, refPrefix: "users/alice/f" }),
          { brought: ["users/alice/fix", "users/alice/old"] },
        );
        yield* workflow.forgetRefs!({ cwd: repository, refNames: ["users/alice/old"] });
        assert.deepStrictEqual(yield* remoteRefs, ["users/alice/fix"]);
        // A list that fails around the fetch leaves the fetch alone: it brought nothing to forget.
        NodeFS.writeFileSync(`${repository}/.kite/refs-broken`, "");
        assert.deepStrictEqual(
          yield* workflow.fetchRefs!({ cwd: repository, refPrefix: "users/bob/" }),
          { brought: [] },
        );
        NodeFS.rmSync(`${repository}/.kite/refs-broken`);
        yield* workflow.forgetRefs!({ cwd: repository, refNames: ["users/bob/docs"] });
        // A fetch that fails after bringing branches still reports them.
        NodeFS.writeFileSync(`${repository}/.kite/no-match`, "");
        const late = yield* workflow.fetchRefs!({ cwd: repository, refPrefix: "users/bob/x" });
        assert.deepStrictEqual(late.brought, ["users/bob/docs"]);
        assert.strictEqual(late.failure?.detail, "No branches start with users/bob/x");
        NodeFS.rmSync(`${repository}/.kite/no-match`);
        yield* workflow.forgetRefs!({ cwd: repository, refNames: ["users/bob/docs"] });
        // What the checkout already had is not the fetch's.
        assert.deepStrictEqual(
          yield* workflow.fetchRefs!({ cwd: repository, refPrefix: "users/alice/" }),
          { brought: ["users/alice/old"] },
        );
        yield* workflow.forgetRefs!({ cwd: repository, refNames: ["users/alice/old"] });
        yield* workflow.fetchRemote!({ cwd: repository });
        assert.deepStrictEqual(yield* remoteRefs, ["users/alice/fix", "release/1.0"]);
        // A CLI could take these for an option, or for no prefix at all.
        for (const refPrefix of ["-v", ""]) {
          const refused = yield* workflow.fetchRefs!({ cwd: repository, refPrefix }).pipe(
            Effect.flip,
          );
          assert.include(refused.message, "cannot start branch names");
        }
        // A failure reads as the plugin's last stderr line, without its script path and folder.
        NodeFS.writeFileSync(`${repository}/.kite/offline`, "");
        const offline = yield* workflow.fetchRefs!({ cwd: repository, refPrefix: "users/bob/" });
        assert.strictEqual(offline.failure?.detail, "Kite cannot reach the server");
        NodeFS.rmSync(`${repository}/.kite/offline`);
        assert.deepStrictEqual(
          fakeCalls(repository).filter((call) => call.startsWith("fetch-re")),
          [
            "fetch-refs users/alice/f",
            "fetch-refs users/bob/",
            "fetch-refs users/bob/x",
            "fetch-refs users/alice/",
            "fetch-remote",
            "fetch-refs users/bob/",
          ],
        );
      }).pipe(Effect.provide(layer), Effect.scoped),
  );

  it.live("creates a worktree where T3 puts it, keeps the project subfolder, and removes it", () =>
    Effect.gen(function* () {
      const { driver, repository, home, plugins } = yield* setup();
      const workflow = driver!.workflow!;
      const created = yield* workflow.createWorktree!({
        cwd: `${repository}/sub`,
        refName: "main",
        newRefName: "t3code/feature",
        path: null,
      });
      const { worktree } = created;
      assert.isTrue(worktree.path.startsWith(`${home}/worktrees/`));
      assert.strictEqual(worktree.refName, "t3code/feature");
      assert.strictEqual(worktree.projectPath, `${worktree.path}/sub`);
      assert.deepStrictEqual(yield* workflow.listWorktrees!({ cwd: repository }), [worktree.path]);
      assert.deepStrictEqual(yield* workflow.listWorktreeRefs!({ cwd: repository }), [
        { path: worktree.path, ref: "t3code/feature" },
      ]);
      const refs = yield* workflow.listRefs!({ cwd: repository });
      assert.strictEqual(
        refs.refs.find((ref) => ref.name === "t3code/feature")?.worktreePath,
        worktree.path,
      );
      assert.isTrue(refs.isAtRepositoryRoot);
      assert.isFalse((yield* workflow.listRefs!({ cwd: `${repository}/sub` })).isAtRepositoryRoot);
      // The repository itself, and a checkout holding the caller, are never removed.
      const repositoryAlias = `${NodeFS.mkdtempSync(`${NodeOS.tmpdir()}/t3-kite-alias-`)}/repo`;
      NodeFS.symlinkSync(repository, repositoryAlias);
      for (const [cwd, target] of [
        [`${repository}/sub`, repository],
        [`${worktree.path}/sub`, worktree.path],
        // Another spelling of the repository is still the repository.
        [`${repository}/sub`, repositoryAlias],
      ] as const) {
        const refused = yield* workflow.removeWorktree!({ cwd, path: target }).pipe(Effect.flip);
        assert.include(refused.message, "not a worktree");
      }
      assert.isTrue(NodeFS.existsSync(worktree.path));

      // Without force, local work keeps the checkout, as `git worktree remove` does.
      const original = NodeFS.readFileSync(`${worktree.path}/a.txt`, "utf8");
      NodeFS.writeFileSync(`${worktree.path}/a.txt`, "local work\n");
      const dirty = yield* workflow.removeWorktree!({
        cwd: `${repository}/sub`,
        path: worktree.projectPath!,
        force: false,
      }).pipe(Effect.flip);
      assert.include(dirty.message, "uncommitted changes");
      assert.isTrue(NodeFS.existsSync(`${worktree.path}/a.txt`));
      // Cleanup's forced removal lets only untracked files go, and holds what it found on the
      // driver's own last look: a tracked edit, another branch or an unpushed commit keeps it.
      NodeFS.writeFileSync(`${worktree.path}/scratch.tmp`, "scratch\n");
      const guarded = (refName: string) =>
        workflow.removeWorktree!({
          cwd: `${repository}/sub`,
          path: worktree.projectPath!,
          force: true,
          onlyIfUnchanged: { refName },
        }).pipe(Effect.flip);
      assert.include((yield* guarded("t3code/feature")).message, "uncommitted changes (1 file)");
      NodeFS.writeFileSync(`${worktree.path}/a.txt`, original);
      // Nor does an untracked file listed since cleanup looked go, with nothing else changed:
      // a repository moved in is one.
      const listedSince = yield* workflow.removeWorktree!({
        cwd: `${repository}/sub`,
        path: worktree.projectPath!,
        force: true,
        onlyIfUnchanged: { refName: "t3code/feature", files: [] },
      }).pipe(Effect.flip);
      assert.include(listedSince.message, "files that were not there when it was checked");
      assert.include((yield* guarded("t3code/other")).message, "is on another branch");
      NodeFS.writeFileSync(`${worktree.path}/.kite/ahead`, "1\n");
      assert.include((yield* guarded("t3code/feature")).message, "commits that are not pushed");
      NodeFS.rmSync(`${worktree.path}/.kite/ahead`);
      assert.isTrue(NodeFS.existsSync(`${worktree.path}/a.txt`));
      NodeFS.rmSync(`${worktree.path}/scratch.tmp`);

      // A folder put where a listed checkout was is not removed, even forced.
      NodeFS.renameSync(worktree.path, `${worktree.path}-moved`);
      // Nor is one that is gone removed for cleanup: there is no checkout left to look at.
      const gone = yield* workflow.removeWorktree!({
        cwd: `${repository}/sub`,
        path: worktree.path,
        force: true,
        onlyIfUnchanged: { refName: "t3code/feature" },
      }).pipe(Effect.flip);
      assert.include(gone.message, "is not the Kite checkout it was");
      NodeFS.mkdirSync(worktree.path);
      NodeFS.writeFileSync(`${worktree.path}/mine.txt`, "mine\n");
      const replaced = yield* workflow.removeWorktree!({
        cwd: `${repository}/sub`,
        path: worktree.path,
        force: true,
      }).pipe(Effect.flip);
      assert.include(replaced.message, "is not a Kite checkout");
      // Nor for cleanup, whatever it found in the checkout that was there.
      const replacedForCleanup = yield* workflow.removeWorktree!({
        cwd: `${repository}/sub`,
        path: worktree.path,
        force: true,
        onlyIfUnchanged: { refName: "t3code/feature", files: ["mine.txt"] },
      }).pipe(Effect.flip);
      assert.match(replacedForCleanup.message, /is not (a|the) Kite checkout/);
      assert.isTrue(NodeFS.existsSync(`${worktree.path}/mine.txt`));
      NodeFS.rmSync(worktree.path, { recursive: true });
      NodeFS.renameSync(`${worktree.path}-moved`, worktree.path);

      // On macOS a firmlinked spelling of the repository is still the repository. Elsewhere the
      // spelling does not exist and the case is skipped.
      const aliased = `/System/Volumes/Data${NodeFS.realpathSync(repository)}`;
      if (NodeFS.existsSync(aliased)) {
        const aliasRefused = yield* workflow.removeWorktree!({
          cwd: `${repository}/sub`,
          path: aliased,
        }).pipe(Effect.flip);
        assert.include(aliasRefused.message, "not a worktree");
      }
      // A Git repository nested in the checkout names itself, not the checkout around it.
      NodeFS.mkdirSync(`${worktree.path}/inner/.git`, { recursive: true });
      const nested = yield* workflow.removeWorktree!({
        cwd: `${repository}/sub`,
        path: `${worktree.path}/inner`,
        force: true,
      }).pipe(Effect.flip);
      assert.include(nested.message, "is not a Kite checkout");
      assert.isTrue(NodeFS.existsSync(`${worktree.path}/a.txt`));
      NodeFS.rmSync(`${worktree.path}/inner`, { recursive: true });
      // So does another installed plugin's checkout.
      yield* plugins.importFolder(
        writeFakeVcsPlugin(NodeFS.mkdtempSync(`${NodeOS.tmpdir()}/t3-other-plugin-`), {
          id: "other",
          extraManifest: { detect: { markers: [".other/HEAD"] } },
        }),
      );
      NodeFS.mkdirSync(`${worktree.path}/theirs/.other`, { recursive: true });
      NodeFS.writeFileSync(`${worktree.path}/theirs/.other/HEAD`, "main\n");
      const theirs = yield* workflow.removeWorktree!({
        cwd: `${repository}/sub`,
        path: `${worktree.path}/theirs`,
        force: true,
      }).pipe(Effect.flip);
      assert.include(theirs.message, "is not a Kite checkout");
      assert.isTrue(NodeFS.existsSync(`${worktree.path}/a.txt`));
      NodeFS.rmSync(`${worktree.path}/theirs`, { recursive: true });

      // Callers pass the thread's folder, the subfolder; the whole checkout goes, as with Git.
      // Not forced, the plugin is told local changes must not go, and to keep the branch.
      yield* workflow.removeWorktree!({ cwd: `${repository}/sub`, path: worktree.projectPath! });
      assert.isFalse(NodeFS.existsSync(worktree.path));
      assert.include(fakeCalls(repository), `worktree-remove ${worktree.path} false true`);
      assert.include(
        (yield* workflow.listRefs!({ cwd: repository })).refs.map((ref) => ref.name),
        "t3code/feature",
      );
      assert.deepStrictEqual(yield* workflow.listWorktrees!({ cwd: repository }), []);

      // Never into a folder that holds files: the plugin's command could write over them.
      NodeFS.mkdirSync(worktree.path);
      NodeFS.writeFileSync(`${worktree.path}/a.txt`, "mine\n");
      const occupied = yield* workflow.createWorktree!({
        cwd: `${repository}/sub`,
        refName: "t3code/feature",
        path: worktree.path,
      }).pipe(Effect.flip);
      assert.include(occupied.message, "already holds files");
      assert.strictEqual(NodeFS.readFileSync(`${worktree.path}/a.txt`, "utf8"), "mine\n");
      NodeFS.rmSync(worktree.path, { recursive: true });

      // Brought back on the branch it had, as T3 Code does after cleanup removed a worktree.
      yield* workflow.pruneWorktrees!({ cwd: `${repository}/sub` });
      const restored = yield* workflow.createWorktree!({
        cwd: `${repository}/sub`,
        refName: "t3code/feature",
        path: worktree.path,
      });
      assert.strictEqual(restored.worktree.refName, "t3code/feature");
      assert.strictEqual(
        NodeFS.readFileSync(`${worktree.path}/.kite/HEAD`, "utf8").trim(),
        "t3code/feature",
      );
      assert.include(fakeCalls(repository), `worktree-attach ${worktree.path} t3code/feature`);

      // Forced for cleanup, the untracked file it saw listed goes with the checkout. Removed with
      // its last thread, the plugin may let the branch go too.
      NodeFS.writeFileSync(`${worktree.path}/scratch.tmp`, "scratch\n");
      yield* workflow.removeWorktree!({
        cwd: `${repository}/sub`,
        path: worktree.path,
        force: true,
        onlyIfUnchanged: { refName: "t3code/feature", files: ["scratch.tmp"] },
        keepRef: false,
      });
      assert.isFalse(NodeFS.existsSync(worktree.path));
      assert.include(fakeCalls(repository), `worktree-remove ${worktree.path} true false`);
      assert.notInclude(
        (yield* workflow.listRefs!({ cwd: repository })).refs.map((ref) => ref.name),
        "t3code/feature",
      );
    }).pipe(Effect.provide(layer), Effect.scoped),
  );

  it.live("captures, diffs and restores native snapshots", () =>
    Effect.gen(function* () {
      const { driver, repository, sql } = yield* setup({ checkpoints: ["native"] });
      const checkpoints = driver!.checkpoints;
      yield* checkpoints.captureCheckpoint({ cwd: repository, checkpointRef: ref("0") });
      NodeFS.writeFileSync(`${repository}/a.txt`, "edited\n");
      yield* checkpoints.captureCheckpoint({ cwd: repository, checkpointRef: ref("1") });

      const diff = { cwd: repository, fromCheckpointRef: ref("0"), toCheckpointRef: ref("1") };
      const patch = yield* checkpoints.diffCheckpoints({ ...diff, ignoreWhitespace: false });
      assert.include(patch, "+edited");
      const numstat = yield* checkpoints.diffCheckpoints({
        ...diff,
        ignoreWhitespace: false,
        format: "numstat",
      });
      assert.strictEqual(numstat, "1\t1\ta.txt\0");
      // A patch without the a/ and b/ prefixes is read the same way.
      NodeFS.writeFileSync(`${repository}/.kite/no-prefix`, "");
      assert.strictEqual(
        yield* checkpoints.diffCheckpoints({ ...diff, ignoreWhitespace: false, format: "numstat" }),
        "1\t1\ta.txt\0",
      );
      NodeFS.rmSync(`${repository}/.kite/no-prefix`);

      // An added "++i;" is the hunk line "+++i;", not a file header.
      NodeFS.writeFileSync(`${repository}/a.txt`, "++i;\n");
      yield* checkpoints.captureCheckpoint({ cwd: repository, checkpointRef: ref("1b") });
      assert.strictEqual(
        yield* checkpoints.diffCheckpoints({
          cwd: repository,
          fromCheckpointRef: ref("1"),
          toCheckpointRef: ref("1b"),
          ignoreWhitespace: false,
          format: "numstat",
        }),
        "1\t1\ta.txt\0",
      );

      // Git quotes a name outside ASCII; the summary still lists it.
      NodeFS.writeFileSync(`${repository}/café.txt`, "new\n");
      yield* checkpoints.captureCheckpoint({ cwd: repository, checkpointRef: ref("2") });
      const quoted = yield* checkpoints.diffCheckpoints({
        cwd: repository,
        fromCheckpointRef: ref("1b"),
        toCheckpointRef: ref("2"),
        ignoreWhitespace: false,
        format: "numstat",
      });
      assert.strictEqual(quoted, "1\t0\tcafé.txt\0");

      // A snapshot the plugin gave two checkpoints stays until the last of them is deleted.
      const [shared] = yield* sql<{ readonly revision: string }>`
        SELECT revision FROM atelier_vcs_plugin_checkpoint_records
        WHERE checkpoint_ref = ${ref("2")}
      `;
      yield* sql`
        INSERT INTO atelier_vcs_plugin_checkpoint_records
          (repository_root, checkpoint_ref, plugin_id, strategy, revision, created_at)
        SELECT repository_root, ${ref("2-again")}, plugin_id, strategy, revision, created_at
        FROM atelier_vcs_plugin_checkpoint_records WHERE checkpoint_ref = ${ref("2")}
      `;
      yield* checkpoints.deleteCheckpointRefs({ cwd: repository, checkpointRefs: [ref("2")] });
      assert.isTrue(
        yield* checkpoints.verifyRestorable!({ cwd: repository, checkpointRef: ref("2-again") }),
      );
      // Another checkout sharing the plugin's store holds it too.
      yield* sql`
        INSERT INTO atelier_vcs_plugin_checkpoint_records
          (repository_root, checkpoint_ref, plugin_id, strategy, revision, created_at)
        SELECT ${`${repository}-worktree`}, checkpoint_ref, plugin_id, strategy, revision, created_at
        FROM atelier_vcs_plugin_checkpoint_records WHERE checkpoint_ref = ${ref("2-again")}
      `;
      yield* checkpoints.deleteCheckpointRefs({
        cwd: repository,
        checkpointRefs: [ref("2-again")],
      });
      assert.isTrue(NodeFS.existsSync(`${repository}/.kite/snapshots/${shared!.revision}`));
      yield* sql`
        DELETE FROM atelier_vcs_plugin_checkpoint_records
        WHERE repository_root = ${`${repository}-worktree`}
      `;
      // A deletion the plugin cannot finish still forgets the checkpoint: a record left behind
      // would read as one still there, such as an earlier rewind's.
      NodeFS.writeFileSync(`${repository}/.kite/broken-drop`, "");
      yield* checkpoints.deleteCheckpointRefs({ cwd: repository, checkpointRefs: [ref("1b")] });
      assert.isFalse(
        yield* checkpoints.hasCheckpointRef({ cwd: repository, checkpointRef: ref("1b") }),
      );
      NodeFS.rmSync(`${repository}/.kite/broken-drop`);

      assert.isTrue(
        yield* checkpoints.restoreCheckpoint({ cwd: repository, checkpointRef: ref("0") }),
      );
      assert.strictEqual(NodeFS.readFileSync(`${repository}/a.txt`, "utf8"), "one\n");

      // The plugin snapshots the whole folder, so a nested scope cannot be left out.
      const nested = yield* checkpoints
        .captureCheckpoint({ cwd: repository, checkpointRef: ref("n"), excludePaths: ["sub"] })
        .pipe(Effect.flip);
      assert.strictEqual(nested._tag, "VcsUnsupportedOperationError");
      const aroundNested = yield* checkpoints
        .restoreCheckpoint({ cwd: repository, checkpointRef: ref("0"), excludePaths: ["sub"] })
        .pipe(Effect.flip);
      assert.strictEqual(aroundNested._tag, "VcsUnsupportedOperationError");
      // A rollback learns that before it rewinds the conversation.
      assert.isTrue(
        yield* refuses(
          checkpoints.verifyRestorable!({
            cwd: repository,
            checkpointRef: ref("0"),
            excludePaths: ["sub"],
          }),
        ),
      );
      // Nor does it stand for a project in a subfolder: restoring it would reach the files beside.
      const fromSubfolder = yield* checkpoints
        .captureCheckpoint({ cwd: `${repository}/sub`, checkpointRef: ref("s") })
        .pipe(Effect.flip);
      assert.strictEqual(fromSubfolder._tag, "VcsUnsupportedOperationError");

      // A snapshot the plugin can no longer read still exists, so a turn start keeps its ref,
      // but it cannot be restored, and its diff says why instead of showing nothing.
      NodeFS.rmSync(`${repository}/.kite/snapshots`, { recursive: true });
      assert.isTrue(
        yield* checkpoints.hasCheckpointRef({ cwd: repository, checkpointRef: ref("1") }),
      );
      assert.isTrue(
        yield* refuses(checkpoints.verifyRestorable!({ cwd: repository, checkpointRef: ref("1") })),
      );
      const unreadable = yield* checkpoints
        .diffCheckpoints({ ...diff, ignoreWhitespace: false })
        .pipe(Effect.flip);
      assert.strictEqual(unreadable._tag, "VcsUnsupportedOperationError");
    }).pipe(Effect.provide(layer), Effect.scoped),
  );

  it.live("never uses a strategy the plugin does not list", () =>
    Effect.gen(function* () {
      // Listing only changed-files: never native, and never full.
      const { driver, repository, strategies } = yield* setup({ checkpoints: ["changed-files"] });
      yield* driver!.checkpoints.captureCheckpoint({ cwd: repository, checkpointRef: ref("0") });
      const calls = fakeCalls(repository);
      assert.isFalse(calls.some((call) => call.startsWith("snapshot")));
      assert.isTrue(calls.includes("changed"));
      assert.deepStrictEqual(yield* strategies, ["changed-files"]);

      // A failing listed strategy does not fall back to full either.
      const nativeOnly = yield* setup({ checkpoints: ["native"] });
      NodeFS.writeFileSync(`${nativeOnly.repository}/.kite/broken-snapshots`, "");
      yield* nativeOnly
        .driver!.checkpoints.captureCheckpoint({
          cwd: nativeOnly.repository,
          checkpointRef: ref("0"),
        })
        .pipe(Effect.flip);
      assert.deepStrictEqual(yield* nativeOnly.strategies, []);
    }).pipe(Effect.provide(layer), Effect.scoped),
  );

  it.live("falls through when a native snapshot does not read back", () =>
    Effect.gen(function* () {
      const { driver, repository } = yield* setup({ checkpoints: ["native", "changed-files"] });
      NodeFS.writeFileSync(`${repository}/.kite/broken-snapshots`, "");
      yield* driver!.checkpoints.captureCheckpoint({ cwd: repository, checkpointRef: ref("0") });
      const calls = fakeCalls(repository);
      assert.deepStrictEqual(
        calls.map((call) => call.split(" ")[0]),
        ["snapshot", "snapshot-diff", "changed"],
      );
      assert.isTrue(
        yield* driver!.checkpoints.hasCheckpointRef({ cwd: repository, checkpointRef: ref("0") }),
      );
    }).pipe(Effect.provide(layer), Effect.scoped),
  );

  it.live(
    "keeps a thread on the strategy it fell back to, so its checkpoints stay comparable",
    () =>
      Effect.gen(function* () {
        const { driver, repository, strategies } = yield* setup({
          checkpoints: ["native", "changed-files"],
        });
        const checkpoints = driver!.checkpoints;
        const broken = `${repository}/.kite/broken-snapshots`;
        NodeFS.writeFileSync(broken, "");
        yield* checkpoints.captureCheckpoint({ cwd: repository, checkpointRef: ref("0") });
        // Native works again, but the thread's next checkpoint stays on changed-files.
        NodeFS.rmSync(broken);
        NodeFS.writeFileSync(`${repository}/a.txt`, "edited\n");
        yield* checkpoints.captureCheckpoint({
          cwd: repository,
          checkpointRef: ref("1"),
          previousCheckpointRef: ref("0"),
        });
        assert.deepStrictEqual(yield* strategies, ["changed-files", "changed-files"]);
        const patch = yield* checkpoints.diffCheckpoints({
          cwd: repository,
          fromCheckpointRef: ref("0"),
          toCheckpointRef: ref("1"),
          ignoreWhitespace: false,
        });
        assert.include(patch, "+edited");
        // A new thread, with no previous checkpoint, tries native first again.
        yield* checkpoints.captureCheckpoint({ cwd: repository, checkpointRef: ref("2") });
        assert.deepStrictEqual(yield* strategies, ["changed-files", "changed-files", "native"]);
      }).pipe(Effect.provide(layer), Effect.scoped),
  );

  it.live("leaves the turn without a checkpoint, and says why, when no strategy works", () =>
    Effect.gen(function* () {
      const { driver, repository } = yield* setup({ checkpoints: ["native"] });
      NodeFS.writeFileSync(`${repository}/.kite/broken-snapshots`, "");
      const error = yield* driver!.checkpoints
        .captureCheckpoint({ cwd: repository, checkpointRef: ref("0") })
        .pipe(Effect.flip);
      assert.strictEqual(error._tag, "VcsUnsupportedOperationError");
      const detail = error._tag === "VcsUnsupportedOperationError" ? error.detail : "";
      // The turn shows this note; paths and process details stay in the server log.
      assert.include(detail, "`native`: `diffCheckpoints` exited with code 1.");
      assert.notInclude(detail, repository);
      assert.isFalse(
        yield* driver!.checkpoints.hasCheckpointRef({ cwd: repository, checkpointRef: ref("0") }),
      );

      const none = yield* setup({ checkpoints: [] });
      const unlisted = yield* none
        .driver!.checkpoints.captureCheckpoint({ cwd: none.repository, checkpointRef: ref("0") })
        .pipe(Effect.flip);
      assert.include(
        unlisted._tag === "VcsUnsupportedOperationError" ? unlisted.detail : "",
        "lists no checkpoint strategy",
      );
    }).pipe(Effect.provide(layer), Effect.scoped),
  );

  it.live("changed-files reads only the paths the plugin lists", () =>
    Effect.gen(function* () {
      const { driver, repository } = yield* setup({ checkpoints: ["changed-files"] });
      const checkpoints = driver!.checkpoints;
      // Unreadable and unchanged: reading it would fail the capture.
      NodeFS.writeFileSync(`${repository}/.kite/base/secret.bin`, "base");
      NodeFS.writeFileSync(`${repository}/secret.bin`, "base");
      NodeFS.chmodSync(`${repository}/secret.bin`, 0o000);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => NodeFS.chmodSync(`${repository}/secret.bin`, 0o644)),
      );

      yield* checkpoints.captureCheckpoint({ cwd: repository, checkpointRef: ref("0") });
      NodeFS.writeFileSync(`${repository}/a.txt`, "edited\n");
      NodeFS.rmSync(`${repository}/sub/b.txt`);
      NodeFS.mkdirSync(`${repository}/fresh/deep`, { recursive: true });
      NodeFS.writeFileSync(`${repository}/fresh/deep/c.txt`, "new\n");
      yield* checkpoints.captureCheckpoint({ cwd: repository, checkpointRef: ref("1") });

      const patch = yield* checkpoints.diffCheckpoints({
        cwd: repository,
        fromCheckpointRef: ref("0"),
        toCheckpointRef: ref("1"),
        ignoreWhitespace: false,
      });
      assert.include(patch, "+edited");
      assert.include(patch, "+new");
      assert.include(patch, "-two");
      // Only the files the older side left unchanged came from readFile.
      assert.deepStrictEqual(
        fakeCalls(repository)
          .filter((call) => call.startsWith("show"))
          .toSorted(),
        ["show base-1 a.txt", "show base-1 sub/b.txt"],
      );

      assert.isTrue(
        yield* checkpoints.restoreCheckpoint({ cwd: repository, checkpointRef: ref("0") }),
      );
      assert.strictEqual(NodeFS.readFileSync(`${repository}/a.txt`, "utf8"), "one\n");
      assert.strictEqual(NodeFS.readFileSync(`${repository}/sub/b.txt`, "utf8"), "two\n");
      assert.isFalse(NodeFS.existsSync(`${repository}/fresh`));
    }).pipe(Effect.provide(layer), Effect.scoped),
  );

  it.live("changed-files compares snapshots taken on different revisions", () =>
    Effect.gen(function* () {
      const { driver, repository } = yield* setup({ checkpoints: ["changed-files"] });
      const checkpoints = driver!.checkpoints;
      const kite = `${repository}/.kite`;
      // A commit or a pull: the base moves, and the old one stays readable.
      const moveRevision = (revision: string, files: Readonly<Record<string, string>>) =>
        moveKiteRevision(repository, revision, files);
      const diff = (from: string, to: string, format?: "numstat") =>
        checkpoints.diffCheckpoints({
          cwd: repository,
          fromCheckpointRef: ref(from),
          toCheckpointRef: ref(to),
          ignoreWhitespace: false,
          ...(format ? { format } : {}),
        });
      const note = (from: string, to: string) =>
        diff(from, to).pipe(
          Effect.flip,
          Effect.map((error) =>
            error._tag === "VcsUnsupportedOperationError" ? error.detail : "",
          ),
        );

      NodeFS.writeFileSync(`${repository}/a.txt`, "edited\n");
      yield* checkpoints.captureCheckpoint({ cwd: repository, checkpointRef: ref("0") });
      // The turn commits a.txt and a file no snapshot saw, then pulls changes from elsewhere.
      moveRevision("base-2", {
        "a.txt": "edited\n",
        "own.txt": "own\n",
        "pulled.txt": "theirs\n",
        "sub/b.txt": "upstream\n",
      });
      NodeFS.writeFileSync(`${kite}/external`, "pulled.txt\nsub/b.txt\n");
      NodeFS.writeFileSync(`${repository}/sub/b.txt`, "mine\n");
      yield* checkpoints.captureCheckpoint({ cwd: repository, checkpointRef: ref("1") });

      const patch = yield* diff("0", "1");
      // Committed bytes are the snapshot's bytes; what came from elsewhere is not the turn's,
      // unless the turn changed it too.
      assert.notInclude(patch, "a.txt");
      assert.include(patch, "+own");
      assert.notInclude(patch, "pulled.txt");
      assert.include(patch, "-two");
      assert.include(patch, "+mine");
      // The trees are reused: neither the plugin nor its files are read again.
      NodeFS.rmSync(`${kite}/calls.log`);
      assert.deepStrictEqual((yield* diff("0", "1", "numstat")).split("\0").filter(Boolean), [
        "1\t0\town.txt",
        "1\t1\tsub/b.txt",
      ]);
      assert.deepStrictEqual(fakeCalls(repository), []);

      // A failing plugin keeps the note.
      NodeFS.writeFileSync(`${repository}/a.txt`, "again\n");
      yield* checkpoints.captureCheckpoint({ cwd: repository, checkpointRef: ref("2") });
      NodeFS.writeFileSync(`${kite}/broken-revision-files`, "");
      assert.include(yield* note("0", "2"), "revision changed between these checkpoints");
      assert.include(yield* diff("1", "2"), "+again");
      NodeFS.rmSync(`${kite}/broken-revision-files`);

      // Files only others changed cost nothing; more of the turn's own than the limit do not
      // compare.
      const many = (count: number, prefix: string) =>
        Object.fromEntries(
          Array.from({ length: count }, (_, index) => [`${prefix}/${index}.txt`, `${index}\n`]),
        );
      const theirs = many(REVISION_FILES_MAX + 100, "theirs");
      moveRevision("base-3", theirs);
      NodeFS.writeFileSync(`${kite}/external`, Object.keys(theirs).join("\n"));
      yield* checkpoints.captureCheckpoint({ cwd: repository, checkpointRef: ref("3") });
      assert.strictEqual(yield* diff("2", "3"), "");
      moveRevision("base-4", many(REVISION_FILES_MAX + 1, "ours"));
      yield* checkpoints.captureCheckpoint({ cwd: repository, checkpointRef: ref("4") });
      assert.include(
        yield* note("3", "4"),
        `in ${REVISION_FILES_MAX + 1} files, more than the ${REVISION_FILES_MAX}`,
      );

      // A committed mode change shows. A pull that puts a folder where the turn changed a file
      // brings nothing of the turn's into it.
      yield* checkpoints.captureCheckpoint({ cwd: repository, checkpointRef: ref("5") });
      moveRevision("base-5", {});
      for (const root of [`${kite}/base`, repository]) {
        NodeFS.chmodSync(`${root}/own.txt`, 0o755);
        NodeFS.rmSync(`${root}/sub/b.txt`);
        NodeFS.mkdirSync(`${root}/sub/b.txt`);
        NodeFS.writeFileSync(`${root}/sub/b.txt/upstream`, "theirs\n");
      }
      NodeFS.writeFileSync(`${kite}/external`, "sub/b.txt/upstream\n");
      yield* checkpoints.captureCheckpoint({ cwd: repository, checkpointRef: ref("6") });
      const moved = yield* diff("5", "6");
      assert.include(moved, "old mode 100644\nnew mode 100755");
      assert.include(moved, "deleted file mode 100644");
      assert.notInclude(moved, "sub/b.txt/upstream");

      // A file a nested scope took over since the older snapshot is never read.
      moveRevision("base-6", { "nested/f.txt": "base\n" });
      NodeFS.writeFileSync(`${repository}/nested/f.txt`, "changed\n");
      yield* checkpoints.captureCheckpoint({ cwd: repository, checkpointRef: ref("7") });
      moveRevision("base-7", { "kept.txt": "kept\n" });
      for (const root of [`${kite}/base`, repository]) NodeFS.rmSync(`${root}/nested/f.txt`);
      yield* checkpoints.captureCheckpoint({
        cwd: repository,
        checkpointRef: ref("8"),
        excludePaths: ["nested"],
      });
      const nested = yield* checkpoints.diffCheckpoints({
        cwd: repository,
        fromCheckpointRef: ref("7"),
        toCheckpointRef: ref("8"),
        ignoreWhitespace: false,
        excludePaths: ["nested"],
      });
      assert.include(nested, "+kept");
      assert.notInclude(nested, "nested/");

      // A file a pull puts where the turn's new folder had a folder is not the turn's.
      NodeFS.mkdirSync(`${repository}/new/sub`, { recursive: true });
      NodeFS.writeFileSync(`${repository}/new/sub/owned`, "owned\n");
      yield* checkpoints.captureCheckpoint({ cwd: repository, checkpointRef: ref("9") });
      NodeFS.rmSync(`${repository}/new/sub`, { recursive: true });
      moveRevision("base-9", { "new/sub": "upstream\n" });
      NodeFS.writeFileSync(`${kite}/external`, "new/sub\n");
      yield* checkpoints.captureCheckpoint({ cwd: repository, checkpointRef: ref("10") });
      const pulled = yield* diff("9", "10");
      assert.notInclude(pulled, "+upstream");
      assert.include(pulled, "-owned");
    }).pipe(Effect.provide(layer), Effect.scoped),
  );

  it.live("changed-files restores a checkpoint taken on another revision, as Git does", () =>
    Effect.gen(function* () {
      const { driver, repository, sql, home } = yield* setup({ checkpoints: ["changed-files"] });
      const checkpoints = driver!.checkpoints;
      const kite = `${repository}/.kite`;
      const read = (file: string) => NodeFS.readFileSync(`${repository}/${file}`, "utf8");
      const leftovers = () =>
        NodeFS.readdirSync(home, { recursive: true })
          .map(String)
          .filter((entry) => entry.includes("t3-restore-"));
      const exists = (file: string) => NodeFS.existsSync(`${repository}/${file}`);
      const refusal = (input: { readonly cwd: string; readonly checkpointRef: CheckpointRef }) =>
        checkpoints.verifyRestorable!(input).pipe(
          Effect.flip,
          Effect.map((error) =>
            error._tag === "VcsUnsupportedOperationError" ? error.detail : "",
          ),
        );
      // Committed at the checkpoint's base: an executable, a link and a file a pull makes a folder.
      for (const root of [`${kite}/base`, repository]) {
        NodeFS.writeFileSync(`${root}/tool.sh`, "#!/bin/sh\n", { mode: 0o755 });
        NodeFS.symlinkSync("a.txt", `${root}/link`);
        NodeFS.writeFileSync(`${root}/doc`, "doc\n");
        NodeFS.mkdirSync(`${root}/old`);
        NodeFS.writeFileSync(`${root}/old/x.txt`, "x\n");
      }

      NodeFS.writeFileSync(`${repository}/a.txt`, "edited\n");
      NodeFS.mkdirSync(`${repository}/fresh`);
      NodeFS.writeFileSync(`${repository}/fresh/a.txt`, "fresh\n");
      NodeFS.rmSync(`${repository}/old`, { recursive: true });
      const restore = { cwd: repository, checkpointRef: ref("0"), excludePaths: ["nested"] };
      yield* checkpoints.captureCheckpoint(restore);
      // A plugin may list a deleted folder as one entry.
      const [record] = yield* sql<{ readonly filesJson: string }>`
        SELECT files_json AS "filesJson" FROM atelier_vcs_plugin_checkpoint_records
        WHERE checkpoint_ref = ${ref("0")}
      `;
      const files = (JSON.parse(record!.filesJson) as Array<{ readonly path: string }>).map(
        (file) => (file.path === "old/x.txt" ? { path: "old", status: "deleted" } : file),
      );
      yield* sql`
        UPDATE atelier_vcs_plugin_checkpoint_records SET files_json = ${JSON.stringify(files)}
        WHERE checkpoint_ref = ${ref("0")}
      `;
      // The turn commits its work and more, then pulls changes from elsewhere.
      moveKiteRevision(repository, "base-2", {
        "a.txt": "edited\n",
        "fresh/a.txt": "fresh\n",
        "fresh/extra.txt": "extra\n",
        "own.txt": "own\n",
        "pulled.txt": "theirs\n",
        "sub/b.txt": "upstream\n",
        "tool.sh": "changed\n",
        link: null,
        doc: null,
        "doc/page.txt": "page\n",
        "nested/f.txt": "nested\n",
        "old/x.txt": "upstream\n",
      });
      for (const root of [`${kite}/base`, repository]) NodeFS.chmodSync(`${root}/tool.sh`, 0o644);
      NodeFS.writeFileSync(`${kite}/external`, "pulled.txt\nsub/b.txt\ndoc/page.txt\n");
      NodeFS.writeFileSync(`${repository}/sub/b.txt`, "mine\n");
      NodeFS.writeFileSync(`${repository}/scratch.txt`, "scratch\n");

      // A file the VCS ignores where the checkpoint has a file is never taken with the folder.
      NodeFS.writeFileSync(`${repository}/doc/private.txt`, "private\n");
      NodeFS.writeFileSync(`${kite}/ignored`, "doc/private.txt\n");
      assert.include(
        yield* refusal(restore),
        "doc is now a folder holding files Kite does not report",
      );
      NodeFS.rmSync(`${repository}/doc/private.txt`);
      NodeFS.rmSync(`${kite}/ignored`);

      // As Git's rewind resets the index, what is staged goes for each path the rewind touched.
      NodeFS.writeFileSync(
        `${kite}/staged`,
        ["a.txt", "fresh/a.txt", "pulled.txt", "scratch.txt", "nested/f.txt", "c.txt", ""].join(
          "\n",
        ),
      );
      assert.isTrue(yield* checkpoints.verifyRestorable!(restore));
      assert.isTrue(yield* checkpoints.restoreCheckpoint(restore));
      assert.strictEqual(NodeFS.readFileSync(`${kite}/staged`, "utf8"), "nested/f.txt\nc.txt\n");
      assert.deepStrictEqual(leftovers(), []);
      // The files are the checkpoint's, what the commits and the pull changed included.
      assert.strictEqual(read("a.txt"), "edited\n");
      assert.strictEqual(read("fresh/a.txt"), "fresh\n");
      assert.strictEqual(read("sub/b.txt"), "two\n");
      assert.strictEqual(read("tool.sh"), "#!/bin/sh\n");
      assert.notStrictEqual(NodeFS.statSync(`${repository}/tool.sh`).mode & 0o111, 0);
      assert.strictEqual(NodeFS.readlinkSync(`${repository}/link`), "a.txt");
      assert.strictEqual(read("doc"), "doc\n");
      for (const file of ["fresh/extra.txt", "old", "own.txt", "pulled.txt", "scratch.txt"])
        assert.isFalse(exists(file), file);
      // A nested scope keeps its files, and the commits stay.
      assert.strictEqual(read("nested/f.txt"), "nested\n");
      assert.strictEqual(NodeFS.readFileSync(`${kite}/revision`, "utf8"), "base-2");

      // A failing plugin, or a move larger than the diff's bound, refuses before the rewind.
      NodeFS.writeFileSync(`${kite}/broken-revision-files`, "");
      assert.include(yield* refusal(restore), "revision changed since this checkpoint");
      NodeFS.rmSync(`${kite}/broken-revision-files`);
      moveKiteRevision(
        repository,
        "base-3",
        Object.fromEntries(
          Array.from({ length: REVISION_FILES_MAX }, (_, index) => [`bulk/${index}.txt`, "bulk\n"]),
        ),
      );
      const message = `more than the ${REVISION_FILES_MAX} a rewind restores`;
      assert.include(yield* refusal(restore), message);
      const refused = yield* checkpoints.restoreCheckpoint(restore).pipe(Effect.flip);
      assert.include(refused.message, message);
      assert.isTrue(exists("bulk/0.txt"));
      assert.deepStrictEqual(leftovers(), []);
    }).pipe(Effect.provide(layer), Effect.scoped),
  );

  it.live(
    "changed-files rewinds check what lies in the way before the conversation goes back",
    () =>
      Effect.gen(function* () {
        const scenario = Effect.fn("test.scenario")(function* () {
          const { driver, repository, home, sql } = yield* setup({
            checkpoints: ["changed-files"],
          });
          const checkpoints = driver!.checkpoints;
          const restore = (name: string) => ({ cwd: repository, checkpointRef: ref(name) });
          const refusal = (name: string) =>
            checkpoints.verifyRestorable!(restore(name)).pipe(
              Effect.flip,
              Effect.map((error) =>
                error._tag === "VcsUnsupportedOperationError" ? error.detail : error._tag,
              ),
            );
          return {
            checkpoints,
            repository,
            home,
            sql,
            kite: `${repository}/.kite`,
            restore,
            refusal,
          };
        });
        const bothRoots = (kite: string, repository: string, change: (root: string) => void) => {
          for (const root of [`${kite}/base`, repository]) change(root);
        };

        // A file replaced by a new folder, listed deleted before added, comes back.
        {
          const { checkpoints, repository, kite, restore } = yield* scenario();
          yield* checkpoints.captureCheckpoint(restore("0"));
          NodeFS.rmSync(`${repository}/a.txt`);
          NodeFS.mkdirSync(`${repository}/a.txt`);
          NodeFS.writeFileSync(`${repository}/a.txt/child`, "child\n");
          NodeFS.writeFileSync(`${kite}/deletions-first`, "");
          assert.isTrue(yield* checkpoints.verifyRestorable!(restore("0")));
          assert.isTrue(yield* checkpoints.restoreCheckpoint(restore("0")));
          assert.strictEqual(NodeFS.readFileSync(`${repository}/a.txt`, "utf8"), "one\n");
        }

        // A file the revision move put where the checkpoint deleted a folder's file goes.
        {
          const { checkpoints, repository, kite, restore } = yield* scenario();
          NodeFS.rmSync(`${repository}/sub/b.txt`);
          yield* checkpoints.captureCheckpoint(restore("0"));
          moveKiteRevision(repository, "base-2", { "sub/b.txt": null });
          bothRoots(kite, repository, (root) => {
            NodeFS.rmSync(`${root}/sub`, { recursive: true, force: true });
            NodeFS.writeFileSync(`${root}/sub`, "file\n");
          });
          assert.isTrue(yield* checkpoints.verifyRestorable!(restore("0")));
          assert.isTrue(yield* checkpoints.restoreCheckpoint(restore("0")));
          assert.isFalse(NodeFS.existsSync(`${repository}/sub`));
        }

        // An ignored file where a restored file needs its folder is never removed for it.
        {
          const { checkpoints, repository, kite, restore, refusal } = yield* scenario();
          yield* checkpoints.captureCheckpoint(restore("0"));
          moveKiteRevision(repository, "base-2", { "sub/b.txt": null });
          bothRoots(kite, repository, (root) =>
            NodeFS.rmSync(`${root}/sub`, { recursive: true, force: true }),
          );
          NodeFS.writeFileSync(`${repository}/sub`, "ignored\n");
          NodeFS.writeFileSync(`${kite}/ignored`, "sub\n");
          assert.include(
            yield* refusal("0"),
            "sub is now a file Kite does not report, so sub/b.txt cannot be restored",
          );
          assert.strictEqual(NodeFS.readFileSync(`${repository}/sub`, "utf8"), "ignored\n");
        }

        // A link a pull deleted, without its mode at the base, is not guessed into a file.
        {
          const { checkpoints, repository, kite, restore, refusal } = yield* scenario();
          bothRoots(kite, repository, (root) => NodeFS.symlinkSync("a.txt", `${root}/alias`));
          yield* checkpoints.captureCheckpoint(restore("0"));
          moveKiteRevision(repository, "base-2", {});
          bothRoots(kite, repository, (root) => NodeFS.rmSync(`${root}/alias`));
          NodeFS.writeFileSync(`${kite}/external`, "alias\n");
          NodeFS.writeFileSync(`${kite}/no-modes`, "");
          assert.include(yield* refusal("0"), "does not give the mode alias had");
          assert.isFalse(NodeFS.existsSync(`${repository}/alias`));
          // With its mode, a link comes back with its target byte for byte.
          NodeFS.rmSync(`${kite}/no-modes`);
          NodeFS.rmSync(`${kite}/revisions/base-1/alias`);
          NodeFS.symlinkSync("\uFEFFtarget", `${kite}/revisions/base-1/alias`);
          assert.isTrue(yield* checkpoints.restoreCheckpoint(restore("0")));
          assert.strictEqual(NodeFS.readlinkSync(`${repository}/alias`), "\uFEFFtarget");
        }

        // A committed file the checkpoint deleted, where it saved a file, is the VCS's to bring back.
        {
          const { checkpoints, repository, restore } = yield* scenario();
          NodeFS.rmSync(`${repository}/sub`, { recursive: true });
          NodeFS.writeFileSync(`${repository}/sub`, "file\n");
          yield* checkpoints.captureCheckpoint(restore("0"));
          NodeFS.rmSync(`${repository}/sub`);
          NodeFS.mkdirSync(`${repository}/sub`);
          NodeFS.writeFileSync(`${repository}/sub/b.txt`, "two\n");
          moveKiteRevision(repository, "base-2", { "other.txt": "other\n" });
          assert.isTrue(yield* checkpoints.verifyRestorable!(restore("0")));
          assert.isTrue(yield* checkpoints.restoreCheckpoint(restore("0")));
          assert.strictEqual(NodeFS.readFileSync(`${repository}/sub`, "utf8"), "file\n");
        }

        // Two spellings of one path on a case-insensitive disk are not guessed between.
        {
          const { checkpoints, repository, kite, restore, refusal } = yield* scenario();
          bothRoots(kite, repository, (root) => {
            NodeFS.mkdirSync(`${root}/App`);
            NodeFS.writeFileSync(`${root}/App/keep`, "keep\n");
          });
          yield* checkpoints.captureCheckpoint(restore("0"));
          moveKiteRevision(repository, "base-2", {});
          bothRoots(kite, repository, (root) => NodeFS.renameSync(`${root}/App`, `${root}/app`));
          assert.include(yield* refusal("0"), "differ only in case");
          // Unless the rewind restores neither, as in a nested scope.
          assert.isTrue(
            yield* checkpoints.verifyRestorable!({ ...restore("0"), excludePaths: ["App", "app"] }),
          );
        }

        // A path the staging area cannot be told about, one per line, is never left staged.
        {
          const { checkpoints, repository, restore, refusal } = yield* scenario();
          yield* checkpoints.captureCheckpoint(restore("0"));
          NodeFS.writeFileSync(`${repository}/two\nlines.txt`, "new\n");
          assert.include(yield* refusal("0"), "whose name has a line break");
          assert.isTrue(NodeFS.existsSync(`${repository}/two\nlines.txt`));
        }

        // A new folder the checkpoint saved comes back over a reported file in its place.
        {
          const { checkpoints, repository, restore } = yield* scenario();
          NodeFS.mkdirSync(`${repository}/fresh`);
          NodeFS.writeFileSync(`${repository}/fresh/item.txt`, "item\n");
          yield* checkpoints.captureCheckpoint(restore("0"));
          NodeFS.rmSync(`${repository}/fresh`, { recursive: true });
          NodeFS.writeFileSync(`${repository}/fresh`, "blocker\n");
          assert.isTrue(yield* checkpoints.verifyRestorable!(restore("0")));
          assert.isTrue(yield* checkpoints.restoreCheckpoint(restore("0")));
          assert.strictEqual(NodeFS.readFileSync(`${repository}/fresh/item.txt`, "utf8"), "item\n");
        }

        // A path that cannot be looked at is never taken for one already gone.
        {
          const { checkpoints, repository, restore, refusal } = yield* scenario();
          yield* checkpoints.captureCheckpoint(restore("0"));
          moveKiteRevision(repository, "base-2", { "locked/added.txt": "added\n" });
          NodeFS.chmodSync(`${repository}/locked`, 0o400);
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => NodeFS.chmodSync(`${repository}/locked`, 0o755)),
          );
          assert.include(yield* refusal("0"), "locked/added.txt cannot be looked at");
        }

        // A folder the checkpoint deleted as one entry: its committed files are the VCS's.
        {
          const { checkpoints, repository, sql, restore } = yield* scenario();
          NodeFS.rmSync(`${repository}/sub`, { recursive: true });
          NodeFS.writeFileSync(`${repository}/sub`, "file\n");
          yield* checkpoints.captureCheckpoint(restore("0"));
          yield* sql`
          UPDATE atelier_vcs_plugin_checkpoint_records
          SET files_json = ${JSON.stringify([
            { path: "sub", status: "deleted" },
            { path: "sub", status: "added" },
          ])}
          WHERE checkpoint_ref = ${ref("0")}
        `;
          NodeFS.rmSync(`${repository}/sub`);
          NodeFS.mkdirSync(`${repository}/sub`);
          NodeFS.writeFileSync(`${repository}/sub/b.txt`, "two\n");
          moveKiteRevision(repository, "base-2", { "other.txt": "other\n" });
          assert.isTrue(yield* checkpoints.verifyRestorable!(restore("0")));
          assert.isTrue(yield* checkpoints.restoreCheckpoint(restore("0")));
          assert.strictEqual(NodeFS.readFileSync(`${repository}/sub`, "utf8"), "file\n");
        }

        // A link to a name that is not UTF-8 cannot be made back from text.
        {
          const { checkpoints, repository, kite, restore, refusal } = yield* scenario();
          const target = Buffer.from([0x74, 0x80, 0x78]);
          bothRoots(kite, repository, (root) => NodeFS.symlinkSync(target, `${root}/odd`));
          yield* checkpoints.captureCheckpoint(restore("0"));
          moveKiteRevision(repository, "base-2", { odd: null });
          NodeFS.mkdirSync(`${kite}/revisions/base-1`, { recursive: true });
          assert.include(yield* refusal("0"), "not UTF-8");
        }

        // A plugin that cannot run says why, before the conversation goes back.
        {
          const { checkpoints, repository, home, restore, refusal } = yield* scenario();
          yield* checkpoints.captureCheckpoint(restore("0"));
          moveKiteRevision(repository, "base-2", { "other.txt": "other\n" });
          NodeFS.rmSync(`${home}/plugins/kite/bin/kite.mjs`);
          assert.notStrictEqual(yield* refusal("0"), "");
          const refused = yield* checkpoints.verifyRestorable!(restore("0")).pipe(Effect.flip);
          assert.strictEqual(refused._tag, "VcsUnsupportedOperationError");
        }
      }).pipe(Effect.provide(layer), Effect.scoped),
  );

  it.live("changed-files restores without writing through links or guessing a deletion", () =>
    Effect.gen(function* () {
      const { driver, repository, sql } = yield* setup({ checkpoints: ["changed-files"] });
      const checkpoints = driver!.checkpoints;
      yield* checkpoints.captureCheckpoint({ cwd: repository, checkpointRef: ref("0") });

      // a.txt became a link to another tracked file; restoring it must not rewrite that file.
      NodeFS.rmSync(`${repository}/a.txt`);
      NodeFS.symlinkSync(`${repository}/sub/b.txt`, `${repository}/a.txt`);
      yield* checkpoints.restoreCheckpoint({ cwd: repository, checkpointRef: ref("0") });
      assert.strictEqual(NodeFS.readFileSync(`${repository}/sub/b.txt`, "utf8"), "two\n");
      assert.isFalse(NodeFS.lstatSync(`${repository}/a.txt`).isSymbolicLink());
      assert.strictEqual(NodeFS.readFileSync(`${repository}/a.txt`, "utf8"), "one\n");

      // A modified file existed at its base: a failed read stops the restore, nothing is deleted.
      NodeFS.writeFileSync(`${repository}/a.txt`, "edited\n");
      NodeFS.writeFileSync(`${repository}/.kite/broken-show`, "");
      assert.isTrue(
        yield* refuses(checkpoints.verifyRestorable!({ cwd: repository, checkpointRef: ref("0") })),
      );
      yield* checkpoints
        .restoreCheckpoint({ cwd: repository, checkpointRef: ref("0") })
        .pipe(Effect.flip);
      assert.strictEqual(NodeFS.readFileSync(`${repository}/a.txt`, "utf8"), "edited\n");

      // Another plugin's record for the same ref sits beside this one, never replacing it.
      yield* sql`
        INSERT INTO atelier_vcs_plugin_checkpoint_records
          (repository_root, checkpoint_ref, plugin_id, strategy, revision, created_at)
        SELECT repository_root, checkpoint_ref, 'other', 'native', 'x', created_at
        FROM atelier_vcs_plugin_checkpoint_records
      `;
      assert.isTrue(
        yield* checkpoints.hasCheckpointRef({ cwd: repository, checkpointRef: ref("0") }),
      );
      yield* sql`DELETE FROM atelier_vcs_plugin_checkpoint_records WHERE plugin_id = 'kite'`;
      assert.isFalse(
        yield* checkpoints.hasCheckpointRef({ cwd: repository, checkpointRef: ref("0") }),
      );

      // A link the VCS tracks comes back as a link, not a copy of what it points to.
      NodeFS.rmSync(`${repository}/.kite/broken-show`);
      NodeFS.writeFileSync(`${repository}/a.txt`, "one\n");
      for (const copy of [`${repository}/.kite/base/alias`, `${repository}/alias`])
        NodeFS.symlinkSync("sub/b.txt", copy);
      yield* checkpoints.captureCheckpoint({ cwd: repository, checkpointRef: ref("1") });
      NodeFS.rmSync(`${repository}/alias`);
      assert.isTrue(
        yield* checkpoints.restoreCheckpoint({ cwd: repository, checkpointRef: ref("1") }),
      );
      assert.strictEqual(NodeFS.readlinkSync(`${repository}/alias`), "sub/b.txt");

      // A new link to a folder is one entry: the folder it leads to is never looked into.
      const linkedFolder = NodeFS.mkdtempSync(`${NodeOS.tmpdir()}/t3-kite-linked-`);
      NodeFS.writeFileSync(`${linkedFolder}/file.txt`, "theirs\n");
      NodeFS.symlinkSync(linkedFolder, `${repository}/shortcut`);
      yield* checkpoints.captureCheckpoint({ cwd: repository, checkpointRef: ref("2") });
      assert.isTrue(
        yield* checkpoints.restoreCheckpoint({ cwd: repository, checkpointRef: ref("2") }),
      );
      assert.isTrue(NodeFS.existsSync(`${linkedFolder}/file.txt`));
      NodeFS.rmSync(`${repository}/shortcut`);
      // Nor one inside a new folder.
      NodeFS.mkdirSync(`${repository}/added`);
      NodeFS.symlinkSync(linkedFolder, `${repository}/added/shortcut`);
      yield* checkpoints.captureCheckpoint({ cwd: repository, checkpointRef: ref("2b") });
      assert.isTrue(
        yield* checkpoints.restoreCheckpoint({ cwd: repository, checkpointRef: ref("2b") }),
      );
      assert.isTrue(NodeFS.existsSync(`${linkedFolder}/file.txt`));
      NodeFS.rmSync(`${repository}/added`, { recursive: true });
    }).pipe(Effect.provide(layer), Effect.scoped),
  );

  it.live("changed-files never removes files on a file system mounted in the checkout", () =>
    Effect.gen(function* () {
      const realFs = yield* FileSystem.FileSystem;
      // A folder reported on another device, as a mount point is.
      let mount: string | null = null;
      const mountReads: string[] = [];
      const mounted = FileSystem.FileSystem.of({
        ...realFs,
        readDirectory: (target, options) => {
          if (mount !== null && (target === mount || target.startsWith(`${mount}/`)))
            mountReads.push(target);
          return realFs.readDirectory(target, options);
        },
        stat: (target) =>
          realFs
            .stat(target)
            .pipe(
              Effect.map((info) =>
                mount !== null && (target === mount || target.startsWith(`${mount}/`))
                  ? { ...info, dev: info.dev + 1n }
                  : info,
              ),
            ),
      });
      yield* Effect.gen(function* () {
        const { driver, repository } = yield* setup({ checkpoints: ["changed-files"] });
        const checkpoints = driver!.checkpoints;
        yield* checkpoints.captureCheckpoint({ cwd: repository, checkpointRef: ref("0") });
        const restore = { cwd: repository, checkpointRef: ref("0") };
        // An added folder loses its own files; one mounted in it is kept, as a repository is.
        NodeFS.mkdirSync(`${repository}/generated/mnt`, { recursive: true });
        NodeFS.writeFileSync(`${repository}/generated/own.txt`, "own\n");
        NodeFS.writeFileSync(`${repository}/generated/mnt/data.txt`, "data\n");
        mount = `${repository}/generated/mnt`;
        // A snapshot of the added folder leaves out the mount inside it.
        yield* checkpoints.captureCheckpoint({ cwd: repository, checkpointRef: ref("m") });
        const added = yield* checkpoints.diffCheckpoints({
          cwd: repository,
          fromCheckpointRef: ref("0"),
          toCheckpointRef: ref("m"),
          ignoreWhitespace: false,
        });
        assert.include(added, "generated/own.txt");
        assert.notInclude(added, "data.txt");
        yield* checkpoints.restoreCheckpoint(restore);
        assert.isFalse(NodeFS.existsSync(`${repository}/generated/own.txt`));
        assert.isTrue(NodeFS.existsSync(`${repository}/generated/mnt/data.txt`));
        // A changed file on a mount is refused before anything changes, so a rollback stops
        // before the conversation does.
        NodeFS.rmSync(`${repository}/generated`, { recursive: true });
        NodeFS.writeFileSync(`${repository}/sub/b.txt`, "changed\n");
        mount = `${repository}/sub`;
        assert.isTrue(yield* refuses(checkpoints.verifyRestorable!(restore)));
        const refused = yield* checkpoints.restoreCheckpoint(restore).pipe(Effect.flip);
        assert.include(refused.message, "another file system mounted in the checkout");
        assert.strictEqual(NodeFS.readFileSync(`${repository}/sub/b.txt`, "utf8"), "changed\n");
        // A saved file whose path is now a mount is refused without reading the mount.
        NodeFS.writeFileSync(`${repository}/sub/b.txt`, "two\n");
        NodeFS.rmSync(`${repository}/a.txt`);
        NodeFS.mkdirSync(`${repository}/a.txt`);
        NodeFS.writeFileSync(`${repository}/a.txt/data`, "data\n");
        mount = `${repository}/a.txt`;
        mountReads.length = 0;
        assert.isTrue(yield* refuses(checkpoints.verifyRestorable!(restore)));
        assert.deepStrictEqual(mountReads, []);
        assert.isTrue(NodeFS.existsSync(`${repository}/a.txt/data`));
      }).pipe(Effect.provideService(FileSystem.FileSystem, mounted));
    }).pipe(Effect.provide(layer), Effect.scoped),
  );

  it.live("changed-files checks a restore without listing a folder behind a linked parent", () =>
    Effect.gen(function* () {
      const realFs = yield* FileSystem.FileSystem;
      const reads: string[] = [];
      const tracked = FileSystem.FileSystem.of({
        ...realFs,
        readDirectory: (target, options) => {
          reads.push(target);
          return realFs.readDirectory(target, options);
        },
      });
      yield* Effect.gen(function* () {
        const { driver, repository } = yield* setup({ checkpoints: ["changed-files"] });
        const checkpoints = driver!.checkpoints;
        NodeFS.writeFileSync(`${repository}/sub/b.txt`, "changed\n");
        yield* checkpoints.captureCheckpoint({ cwd: repository, checkpointRef: ref("0") });
        // sub/ is now a link to a folder where b.txt is a folder of its own.
        const elsewhere = NodeFS.mkdtempSync(`${NodeOS.tmpdir()}/t3-kite-elsewhere-`);
        NodeFS.mkdirSync(`${elsewhere}/b.txt/deep`, { recursive: true });
        NodeFS.writeFileSync(`${elsewhere}/b.txt/deep/one`, "theirs\n");
        NodeFS.rmSync(`${repository}/sub`, { recursive: true });
        NodeFS.symlinkSync(elsewhere, `${repository}/sub`);
        reads.length = 0;
        assert.isTrue(
          yield* refuses(
            checkpoints.verifyRestorable!({ cwd: repository, checkpointRef: ref("0") }),
          ),
        );
        assert.deepStrictEqual(
          reads.filter((target) => target.includes("b.txt")),
          [],
        );
      }).pipe(Effect.provideService(FileSystem.FileSystem, tracked));
    }).pipe(Effect.provide(layer), Effect.scoped),
  );

  it.live("changed-files snapshots never read a repository or mount inside the checkout", () =>
    Effect.gen(function* () {
      const realFs = yield* FileSystem.FileSystem;
      const reads: string[] = [];
      let mount: string | null = null;
      const onMount = (target: string) =>
        mount !== null && (target === mount || target.startsWith(`${mount}/`));
      const tracked = FileSystem.FileSystem.of({
        ...realFs,
        readDirectory: (target, options) => {
          reads.push(target);
          return realFs.readDirectory(target, options);
        },
        stat: (target) =>
          realFs
            .stat(target)
            .pipe(Effect.map((info) => (onMount(target) ? { ...info, dev: info.dev + 1n } : info))),
      });
      yield* Effect.gen(function* () {
        const { driver, repository, plugins } = yield* setup({ checkpoints: ["changed-files"] });
        const checkpoints = driver!.checkpoints;
        yield* plugins.importFolder(
          writeFakeVcsPlugin(NodeFS.mkdtempSync(`${NodeOS.tmpdir()}/t3-other-plugin-`), {
            id: "other",
            extraManifest: { detect: { markers: [".other/HEAD"] } },
          }),
        );
        yield* checkpoints.captureCheckpoint({ cwd: repository, checkpointRef: ref("0") });
        // A new folder holding another plugin's checkout: the checkout is never walked.
        NodeFS.mkdirSync(`${repository}/new/pkg/.other`, { recursive: true });
        NodeFS.writeFileSync(`${repository}/new/pkg/.other/HEAD`, "main\n");
        NodeFS.mkdirSync(`${repository}/new/pkg/deep`);
        NodeFS.writeFileSync(`${repository}/new/pkg/deep/theirs.txt`, "theirs\n");
        NodeFS.writeFileSync(`${repository}/new/own.txt`, "own\n");
        // A changed file listed inside a mount is not read either.
        NodeFS.writeFileSync(`${repository}/sub/b.txt`, "changed on the mount\n");
        mount = `${repository}/sub`;
        reads.length = 0;
        yield* checkpoints.captureCheckpoint({ cwd: repository, checkpointRef: ref("1") });
        assert.deepStrictEqual(
          reads.filter((target) => target.includes("new/pkg/")),
          [],
        );
        const saved = yield* checkpoints.diffCheckpoints({
          cwd: repository,
          fromCheckpointRef: ref("0"),
          toCheckpointRef: ref("1"),
          ignoreWhitespace: false,
        });
        assert.include(saved, "new/own.txt");
        assert.notInclude(saved, "theirs");
        assert.notInclude(saved, "changed on the mount");
      }).pipe(Effect.provideService(FileSystem.FileSystem, tracked));
    }).pipe(Effect.provide(layer), Effect.scoped),
  );

  it.live(
    "changed-files restores leave another plugin's checkout unread and its files in place",
    () =>
      Effect.gen(function* () {
        const realFs = yield* FileSystem.FileSystem;
        const reads: string[] = [];
        const tracked = FileSystem.FileSystem.of({
          ...realFs,
          readDirectory: (target, options) => {
            reads.push(target);
            return realFs.readDirectory(target, options);
          },
        });
        yield* Effect.gen(function* () {
          const { driver, repository, plugins, sql } = yield* setup({
            checkpoints: ["changed-files"],
          });
          const checkpoints = driver!.checkpoints;
          yield* plugins.importFolder(
            writeFakeVcsPlugin(NodeFS.mkdtempSync(`${NodeOS.tmpdir()}/t3-other-plugin-`), {
              id: "other",
              extraManifest: { detect: { markers: [".other/HEAD"] } },
            }),
          );
          // A new folder holding another plugin's checkout: restoring it never reads the checkout.
          NodeFS.mkdirSync(`${repository}/gen/pkg/.other`, { recursive: true });
          NodeFS.writeFileSync(`${repository}/gen/pkg/.other/HEAD`, "main\n");
          NodeFS.mkdirSync(`${repository}/gen/pkg/deep`);
          NodeFS.writeFileSync(`${repository}/gen/pkg/deep/theirs.txt`, "theirs\n");
          yield* checkpoints.captureCheckpoint({ cwd: repository, checkpointRef: ref("0") });
          reads.length = 0;
          assert.isTrue(
            yield* checkpoints.restoreCheckpoint({ cwd: repository, checkpointRef: ref("0") }),
          );
          assert.isTrue(NodeFS.existsSync(`${repository}/gen/pkg/deep/theirs.txt`));
          assert.deepStrictEqual(
            reads.filter((target) => target.includes("gen/pkg")),
            [],
          );
          // sub/ is now another plugin's checkout, and the plugin lists a new file in it.
          NodeFS.mkdirSync(`${repository}/sub/.other`);
          NodeFS.writeFileSync(`${repository}/sub/.other/HEAD`, "main\n");
          NodeFS.writeFileSync(`${repository}/sub/new.txt`, "mine\n");
          yield* checkpoints.captureCheckpoint({ cwd: repository, checkpointRef: ref("1") });
          yield* checkpoints
            .restoreCheckpoint({ cwd: repository, checkpointRef: ref("1") })
            .pipe(Effect.ignore);
          assert.strictEqual(NodeFS.readFileSync(`${repository}/sub/new.txt`, "utf8"), "mine\n");
          // A record that still lists the file, as one saved before such files were left out,
          // does not delete it either, even when Kite reports nothing else in the checkout.
          NodeFS.writeFileSync(`${repository}/.kite/ignored`, "sub/.other\n");
          yield* sql`
            UPDATE atelier_vcs_plugin_checkpoint_records
            SET files_json = ${JSON.stringify([{ path: "sub/new.txt", status: "added" }])}
            WHERE checkpoint_ref = ${ref("1")}
          `;
          yield* checkpoints
            .restoreCheckpoint({ cwd: repository, checkpointRef: ref("1") })
            .pipe(Effect.ignore);
          assert.strictEqual(NodeFS.readFileSync(`${repository}/sub/new.txt`, "utf8"), "mine\n");
          // A saved file whose folder is now another checkout, holding a folder in its place, is
          // refused without reading that folder.
          NodeFS.rmSync(`${repository}/sub/.other`, { recursive: true });
          NodeFS.rmSync(`${repository}/sub/new.txt`);
          NodeFS.rmSync(`${repository}/.kite/ignored`);
          NodeFS.writeFileSync(`${repository}/sub/b.txt`, "saved\n");
          yield* checkpoints.captureCheckpoint({ cwd: repository, checkpointRef: ref("2") });
          NodeFS.rmSync(`${repository}/sub/b.txt`);
          NodeFS.mkdirSync(`${repository}/sub/b.txt/deep`, { recursive: true });
          NodeFS.writeFileSync(`${repository}/sub/b.txt/deep/theirs.txt`, "theirs\n");
          NodeFS.mkdirSync(`${repository}/sub/.other`);
          NodeFS.writeFileSync(`${repository}/sub/.other/HEAD`, "main\n");
          reads.length = 0;
          assert.isTrue(
            yield* refuses(
              checkpoints.verifyRestorable!({ cwd: repository, checkpointRef: ref("2") }),
            ),
          );
          assert.deepStrictEqual(
            reads.filter((target) => target.includes("sub/b.txt")),
            [],
          );
        }).pipe(Effect.provideService(FileSystem.FileSystem, tracked));
      }).pipe(Effect.provide(layer), Effect.scoped),
  );

  it.live("native snapshots never reuse a dropped snapshot's name", () =>
    Effect.gen(function* () {
      const { driver, repository } = yield* setup({ checkpoints: ["native"] });
      const checkpoints = driver!.checkpoints;
      yield* checkpoints.captureCheckpoint({ cwd: repository, checkpointRef: ref("0") });
      yield* checkpoints.captureCheckpoint({ cwd: repository, checkpointRef: ref("1") });
      yield* checkpoints.deleteCheckpointRefs({ cwd: repository, checkpointRefs: [ref("0")] });
      NodeFS.writeFileSync(`${repository}/a.txt`, "later\n");
      yield* checkpoints.captureCheckpoint({ cwd: repository, checkpointRef: ref("2") });
      // Restoring the second snapshot brings back its own bytes, not the third's.
      yield* checkpoints.restoreCheckpoint({ cwd: repository, checkpointRef: ref("1") });
      assert.strictEqual(NodeFS.readFileSync(`${repository}/a.txt`, "utf8"), "one\n");
    }).pipe(Effect.provide(layer), Effect.scoped),
  );

  it.live("changed-files restores nothing through a linked folder or into a nested scope", () =>
    Effect.gen(function* () {
      const { driver, repository, plugins } = yield* setup({ checkpoints: ["changed-files"] });
      const checkpoints = driver!.checkpoints;
      yield* checkpoints.captureCheckpoint({ cwd: repository, checkpointRef: ref("0") });

      // A deletion recorded under sub/, then sub/ replaced by a link to another folder.
      NodeFS.rmSync(`${repository}/sub/b.txt`);
      yield* checkpoints.captureCheckpoint({ cwd: repository, checkpointRef: ref("1") });
      const elsewhere = NodeFS.mkdtempSync(`${NodeOS.tmpdir()}/t3-kite-elsewhere-`);
      NodeFS.writeFileSync(`${elsewhere}/b.txt`, "keep\n");
      NodeFS.rmSync(`${repository}/sub`, { recursive: true });
      NodeFS.symlinkSync(elsewhere, `${repository}/sub`);
      yield* checkpoints
        .restoreCheckpoint({ cwd: repository, checkpointRef: ref("1") })
        .pipe(Effect.flip);
      assert.strictEqual(NodeFS.readFileSync(`${elsewhere}/b.txt`, "utf8"), "keep\n");
      NodeFS.rmSync(`${repository}/sub`);
      NodeFS.mkdirSync(`${repository}/sub`);
      NodeFS.writeFileSync(`${repository}/sub/b.txt`, "two\n");

      // An added folder holding a nested scope loses only its own files.
      NodeFS.mkdirSync(`${repository}/generated/nested`, { recursive: true });
      NodeFS.writeFileSync(`${repository}/generated/own.txt`, "own\n");
      NodeFS.writeFileSync(`${repository}/generated/nested/keep.txt`, "keep\n");
      // Its staged files go back too, the nested scope's stay staged.
      const staged = `${repository}/.kite/staged`;
      NodeFS.writeFileSync(staged, "generated/own.txt\ngenerated/nested/keep.txt\n");
      yield* checkpoints.restoreCheckpoint({
        cwd: repository,
        checkpointRef: ref("0"),
        excludePaths: ["generated/nested"],
      });
      assert.isFalse(NodeFS.existsSync(`${repository}/generated/own.txt`));
      assert.isTrue(NodeFS.existsSync(`${repository}/generated/nested/keep.txt`));
      assert.strictEqual(NodeFS.readFileSync(staged, "utf8"), "generated/nested/keep.txt\n");
      // A project folder the rewind empties stays, and the staging area is still reset.
      NodeFS.mkdirSync(`${repository}/fresh`);
      const fresh = { cwd: `${repository}/fresh`, checkpointRef: ref("fresh") };
      yield* checkpoints.captureCheckpoint(fresh);
      NodeFS.writeFileSync(`${repository}/fresh/new.txt`, "new\n");
      NodeFS.mkdirSync(`${repository}/fresh/extra/deep`, { recursive: true });
      NodeFS.writeFileSync(`${repository}/fresh/extra/deep/new.txt`, "new\n");
      NodeFS.writeFileSync(staged, "fresh/new.txt\n");
      yield* checkpoints.restoreCheckpoint(fresh);
      assert.deepStrictEqual(NodeFS.readdirSync(`${repository}/fresh`), []);
      assert.strictEqual(NodeFS.readFileSync(staged, "utf8"), "");
      NodeFS.rmSync(`${repository}/fresh`, { recursive: true });
      // A folder deleted as one entry around a nested scope hides what is staged in it.
      for (const copy of [`${repository}/.kite/base/group`, `${repository}/group`])
        NodeFS.mkdirSync(copy, { recursive: true });
      for (const copy of [`${repository}/.kite/base/group`, `${repository}/group`])
        NodeFS.writeFileSync(`${copy}/gone.txt`, "gone\n");
      NodeFS.writeFileSync(`${repository}/.kite/deleted-folders`, "group\n");
      NodeFS.rmSync(`${repository}/group`, { recursive: true });
      const group = { cwd: repository, checkpointRef: ref("group"), excludePaths: ["group/child"] };
      yield* checkpoints.captureCheckpoint(group);
      NodeFS.mkdirSync(`${repository}/group/child`, { recursive: true });
      NodeFS.writeFileSync(`${repository}/group/child/theirs.txt`, "theirs\n");
      NodeFS.writeFileSync(staged, "group/gone.txt\n");
      assert.isTrue(yield* refuses(checkpoints.verifyRestorable!(group)));
      assert.strictEqual(NodeFS.readFileSync(staged, "utf8"), "group/gone.txt\n");
      for (const leftover of [".kite/deleted-folders", ".kite/base/group", "group"])
        NodeFS.rmSync(`${repository}/${leftover}`, { recursive: true });
      // A repository made in an added folder keeps its files and history: Git's, a bare one, or
      // another installed plugin's.
      yield* plugins.importFolder(
        writeFakeVcsPlugin(NodeFS.mkdtempSync(`${NodeOS.tmpdir()}/t3-other-plugin-`), {
          id: "other",
          extraManifest: { detect: { markers: [".other/HEAD"] } },
        }),
      );
      yield* plugins.importFolder(
        writeFakeVcsPlugin(NodeFS.mkdtempSync(`${NodeOS.tmpdir()}/t3-deep-plugin-`), {
          id: "deep",
          extraManifest: { detect: { markers: [".deep/store/HEAD"] } },
        }),
      );
      NodeFS.mkdirSync(`${repository}/generated/clone/.git`, { recursive: true });
      NodeFS.writeFileSync(`${repository}/generated/clone/.git/HEAD`, "ref: refs/heads/main\n");
      NodeFS.writeFileSync(`${repository}/generated/clone/work.txt`, "work\n");
      // Written in another case, as a case-insensitive disk still finds the marker.
      NodeFS.mkdirSync(`${repository}/generated/deep/one/theirs/.OTHER`, { recursive: true });
      NodeFS.writeFileSync(`${repository}/generated/deep/one/theirs/.OTHER/HEAD`, "main\n");
      NodeFS.writeFileSync(`${repository}/generated/deep/one/theirs/work.txt`, "work\n");
      NodeChildProcess.execFileSync("git", [
        "init",
        "-q",
        "--bare",
        `${repository}/generated/bare`,
      ]);
      // Its metadata folder can be a link; the driver still finds the marker through it.
      const metadata = NodeFS.mkdtempSync(`${NodeOS.tmpdir()}/t3-kite-metadata-`);
      NodeFS.writeFileSync(`${metadata}/HEAD`, "main\n");
      NodeFS.mkdirSync(`${repository}/generated/linked`);
      NodeFS.symlinkSync(metadata, `${repository}/generated/linked/.kite`);
      NodeFS.writeFileSync(`${repository}/generated/linked/work.txt`, "work\n");
      // Or a folder further along a marker's path.
      const store = NodeFS.mkdtempSync(`${NodeOS.tmpdir()}/t3-deep-store-`);
      NodeFS.writeFileSync(`${store}/HEAD`, "main\n");
      NodeFS.mkdirSync(`${repository}/generated/deeper/.deep`, { recursive: true });
      NodeFS.symlinkSync(store, `${repository}/generated/deeper/.deep/store`);
      NodeFS.writeFileSync(`${repository}/generated/deeper/work.txt`, "work\n");
      yield* checkpoints.restoreCheckpoint({ cwd: repository, checkpointRef: ref("0") });
      for (const kept of [
        "clone/.git/HEAD",
        "clone/work.txt",
        "deep/one/theirs/.OTHER/HEAD",
        "deep/one/theirs/work.txt",
        "bare/HEAD",
        "linked/work.txt",
        "deeper/work.txt",
      ])
        assert.isTrue(NodeFS.existsSync(`${repository}/generated/${kept}`), kept);
      NodeFS.rmSync(`${repository}/generated`, { recursive: true });

      // Exclusions are relative to the scope's folder.
      yield* checkpoints.captureCheckpoint({ cwd: `${repository}/sub`, checkpointRef: ref("2") });
      NodeFS.writeFileSync(`${repository}/sub/b.txt`, "mine\n");
      yield* checkpoints.restoreCheckpoint({
        cwd: `${repository}/sub`,
        checkpointRef: ref("2"),
        excludePaths: ["b.txt"],
      });
      assert.strictEqual(NodeFS.readFileSync(`${repository}/sub/b.txt`, "utf8"), "mine\n");

      // A deleted executable comes back executable, as its VCS recorded it.
      for (const copy of [`${repository}/.kite/base/run.sh`, `${repository}/run.sh`]) {
        NodeFS.writeFileSync(copy, "#!/bin/sh\n");
        NodeFS.chmodSync(copy, 0o755);
      }
      yield* checkpoints.captureCheckpoint({ cwd: repository, checkpointRef: ref("3") });
      NodeFS.rmSync(`${repository}/run.sh`);
      yield* checkpoints.restoreCheckpoint({ cwd: repository, checkpointRef: ref("3") });
      assert.notStrictEqual(NodeFS.statSync(`${repository}/run.sh`).mode & 0o111, 0);
      // A modified file returns to the mode its VCS recorded, not the one it has now.
      NodeFS.writeFileSync(`${repository}/run.sh`, "#!/bin/sh\necho changed\n");
      NodeFS.chmodSync(`${repository}/run.sh`, 0o644);
      yield* checkpoints.restoreCheckpoint({ cwd: repository, checkpointRef: ref("3") });
      assert.notStrictEqual(NodeFS.statSync(`${repository}/run.sh`).mode & 0o111, 0);

      // A listed new folder holding a nested scope is captured without that scope's files, and
      // without reading them: one there that cannot be read does not stop the capture.
      NodeFS.mkdirSync(`${repository}/made/child`, { recursive: true });
      NodeFS.writeFileSync(`${repository}/made/own.txt`, "own\n");
      NodeFS.writeFileSync(`${repository}/made/child/theirs.txt`, "theirs\n");
      NodeFS.writeFileSync(`${repository}/made/child/locked.txt`, "locked\n");
      NodeFS.chmodSync(`${repository}/made/child/locked.txt`, 0o000);
      yield* checkpoints.captureCheckpoint({
        cwd: repository,
        checkpointRef: ref("4"),
        excludePaths: ["made/child"],
      });
      const madePatch = yield* checkpoints.diffCheckpoints({
        cwd: repository,
        fromCheckpointRef: ref("3"),
        toCheckpointRef: ref("4"),
        ignoreWhitespace: false,
        excludePaths: ["made/child"],
      });
      assert.include(madePatch, "made/own.txt");
      assert.notInclude(madePatch, "theirs.txt");
      NodeFS.rmSync(`${repository}/made`, { recursive: true });

      // A base file now replaced by a folder holding a nested scope is not restored over it.
      for (const copy of [`${repository}/.kite/base/bundle`, `${repository}/bundle`])
        NodeFS.writeFileSync(copy, "bundle\n");
      yield* checkpoints.captureCheckpoint({ cwd: repository, checkpointRef: ref("5") });
      NodeFS.rmSync(`${repository}/bundle`);
      NodeFS.mkdirSync(`${repository}/bundle/child`, { recursive: true });
      NodeFS.writeFileSync(`${repository}/bundle/child/theirs.txt`, "theirs\n");
      const aroundChild = {
        cwd: repository,
        checkpointRef: ref("5"),
        excludePaths: ["bundle/child"],
      };
      // A rollback learns that before it rewinds the conversation.
      assert.isTrue(yield* refuses(checkpoints.verifyRestorable!(aroundChild)));
      yield* checkpoints.restoreCheckpoint(aroundChild).pipe(Effect.flip);
      assert.isTrue(NodeFS.existsSync(`${repository}/bundle/child/theirs.txt`));
      NodeFS.rmSync(`${repository}/bundle`, { recursive: true });
      NodeFS.rmSync(`${repository}/.kite/base/bundle`);

      // Nor is a deleted file's path removed when files Kite does not report sit there now.
      for (const copy of [`${repository}/.kite/base/bundle`, `${repository}/bundle`])
        NodeFS.writeFileSync(copy, "bundle\n");
      NodeFS.rmSync(`${repository}/bundle`);
      yield* checkpoints.captureCheckpoint({ cwd: repository, checkpointRef: ref("5a") });
      NodeFS.mkdirSync(`${repository}/bundle`);
      NodeFS.writeFileSync(`${repository}/bundle/private.txt`, "notes\n");
      NodeFS.writeFileSync(`${repository}/.kite/ignored`, "bundle/private.txt\n");
      const overIgnored = { cwd: repository, checkpointRef: ref("5a") };
      assert.isTrue(yield* refuses(checkpoints.verifyRestorable!(overIgnored)));
      yield* checkpoints.restoreCheckpoint(overIgnored).pipe(Effect.flip);
      assert.isTrue(NodeFS.existsSync(`${repository}/bundle/private.txt`));
      // Nor is a base file written back over them.
      NodeFS.writeFileSync(`${repository}/.kite/ignored`, "");
      NodeFS.rmSync(`${repository}/bundle`, { recursive: true });
      NodeFS.writeFileSync(`${repository}/bundle`, "bundle\n");
      yield* checkpoints.captureCheckpoint({ cwd: repository, checkpointRef: ref("5c") });
      NodeFS.rmSync(`${repository}/bundle`);
      NodeFS.mkdirSync(`${repository}/bundle`);
      NodeFS.writeFileSync(`${repository}/bundle/private.txt`, "notes\n");
      NodeFS.writeFileSync(`${repository}/.kite/ignored`, "bundle/private.txt\n");
      const baseOverIgnored = { cwd: repository, checkpointRef: ref("5c") };
      assert.isTrue(yield* refuses(checkpoints.verifyRestorable!(baseOverIgnored)));
      yield* checkpoints.restoreCheckpoint(baseOverIgnored).pipe(Effect.flip);
      assert.isTrue(NodeFS.existsSync(`${repository}/bundle/private.txt`));
      NodeFS.rmSync(`${repository}/.kite/ignored`);
      NodeFS.rmSync(`${repository}/bundle`, { recursive: true });
      NodeFS.rmSync(`${repository}/.kite/base/bundle`);

      // Nor is a file the checkpoint saved checked out over a folder holding a repository.
      NodeFS.writeFileSync(`${repository}/bundle`, "saved\n");
      yield* checkpoints.captureCheckpoint({ cwd: repository, checkpointRef: ref("5b") });
      NodeFS.rmSync(`${repository}/bundle`);
      NodeFS.mkdirSync(`${repository}/bundle/child/.git`, { recursive: true });
      NodeFS.writeFileSync(`${repository}/bundle/child/work.txt`, "work\n");
      const overRepository = { cwd: repository, checkpointRef: ref("5b") };
      assert.isTrue(yield* refuses(checkpoints.verifyRestorable!(overRepository)));
      yield* checkpoints.restoreCheckpoint(overRepository).pipe(Effect.flip);
      assert.isTrue(NodeFS.existsSync(`${repository}/bundle/child/work.txt`));
      NodeFS.rmSync(`${repository}/bundle`, { recursive: true });

      // A project in a new folder: the plugin names only the folder around it.
      NodeFS.mkdirSync(`${repository}/fresh/app`, { recursive: true });
      NodeFS.writeFileSync(`${repository}/fresh/app/file.txt`, "first\n");
      const app = `${repository}/fresh/app`;
      yield* checkpoints.captureCheckpoint({ cwd: app, checkpointRef: ref("6") });
      NodeFS.writeFileSync(`${repository}/fresh/app/file.txt`, "second\n");
      yield* checkpoints.captureCheckpoint({ cwd: app, checkpointRef: ref("7") });
      assert.include(
        yield* checkpoints.diffCheckpoints({
          cwd: app,
          fromCheckpointRef: ref("6"),
          toCheckpointRef: ref("7"),
          ignoreWhitespace: false,
        }),
        "+second",
      );
      NodeFS.rmSync(`${repository}/fresh`, { recursive: true });

      // Files of a moved base cannot be restored, and a rollback learns that up front.
      NodeFS.writeFileSync(`${repository}/.kite/revision`, "base-2");
      assert.isTrue(
        yield* refuses(checkpoints.verifyRestorable!({ cwd: repository, checkpointRef: ref("0") })),
      );
    }).pipe(Effect.provide(layer), Effect.scoped),
  );

  it.live("full keeps file bytes the repository's attributes would convert", () =>
    Effect.gen(function* () {
      const { driver, repository } = yield* setup({ checkpoints: ["full"] });
      const checkpoints = driver!.checkpoints;
      NodeFS.writeFileSync(`${repository}/.gitattributes`, "*.txt text eol=lf\n");
      NodeFS.writeFileSync(`${repository}/crlf.txt`, "x\r\n");
      yield* checkpoints.captureCheckpoint({ cwd: repository, checkpointRef: ref("0") });
      NodeFS.writeFileSync(`${repository}/crlf.txt`, "changed\r\n");
      yield* checkpoints.restoreCheckpoint({ cwd: repository, checkpointRef: ref("0") });
      assert.strictEqual(NodeFS.readFileSync(`${repository}/crlf.txt`, "utf8"), "x\r\n");
    }).pipe(Effect.provide(layer), Effect.scoped),
  );

  it.live("full stages the whole folder, but never the VCS's own metadata", () =>
    Effect.gen(function* () {
      const { driver, repository, sql, home, plugins } = yield* setup({ checkpoints: ["full"] });
      const checkpoints = driver!.checkpoints;
      yield* checkpoints.captureCheckpoint({ cwd: repository, checkpointRef: ref("0") });
      NodeFS.writeFileSync(`${repository}/a.txt`, "edited\n");
      NodeFS.writeFileSync(`${repository}/new.txt`, "new\n");
      yield* checkpoints.captureCheckpoint({ cwd: repository, checkpointRef: ref("1") });
      const patch = yield* checkpoints.diffCheckpoints({
        cwd: repository,
        fromCheckpointRef: ref("0"),
        toCheckpointRef: ref("1"),
        ignoreWhitespace: false,
      });
      assert.include(patch, "b/new.txt");
      assert.notInclude(patch, ".kite/");
      NodeFS.writeFileSync(`${repository}/.kite/staged`, "a.txt\nnew.txt\nc.txt\n");
      yield* checkpoints.restoreCheckpoint({ cwd: repository, checkpointRef: ref("0") });
      assert.strictEqual(NodeFS.readFileSync(`${repository}/a.txt`, "utf8"), "one\n");
      assert.isFalse(NodeFS.existsSync(`${repository}/new.txt`));
      assert.strictEqual(NodeFS.readFileSync(`${repository}/.kite/staged`, "utf8"), "c.txt\n");

      // Excluded names are literal: "[ab]" is not a pattern that also matches "a".
      NodeFS.mkdirSync(`${repository}/[ab]`);
      NodeFS.mkdirSync(`${repository}/a`);
      NodeFS.writeFileSync(`${repository}/[ab]/x.txt`, "x\n");
      NodeFS.writeFileSync(`${repository}/a/y.txt`, "y\n");
      yield* checkpoints.captureCheckpoint({
        cwd: repository,
        checkpointRef: ref("2"),
        excludePaths: ["[ab]"],
      });
      const literal = yield* checkpoints.diffCheckpoints({
        cwd: repository,
        fromCheckpointRef: ref("0"),
        toCheckpointRef: ref("2"),
        ignoreWhitespace: false,
        excludePaths: ["[ab]"],
      });
      assert.include(literal, "a/y.txt");
      assert.notInclude(literal, "[ab]/x.txt");
      NodeFS.rmSync(`${repository}/[ab]`, { recursive: true });
      NodeFS.rmSync(`${repository}/a`, { recursive: true });

      // Another installed plugin's checkout inside is never staged: Git would read all of it.
      yield* plugins.importFolder(
        writeFakeVcsPlugin(NodeFS.mkdtempSync(`${NodeOS.tmpdir()}/t3-other-plugin-`), {
          id: "other",
          extraManifest: { detect: { markers: [".other/HEAD"] } },
        }),
      );
      NodeFS.mkdirSync(`${repository}/vendor/.other`, { recursive: true });
      NodeFS.writeFileSync(`${repository}/vendor/.other/HEAD`, "main\n");
      // A `.git` beside its marker does not hand it to Git: the plugin wins in the same folder.
      NodeFS.mkdirSync(`${repository}/vendor/.git`);
      NodeFS.writeFileSync(`${repository}/vendor/theirs.txt`, "theirs\n");
      NodeFS.writeFileSync(`${repository}/mine.txt`, "mine\n");
      // Inside a committed Git repository, a child whose `.git` Git cannot read is no repository
      // of its own: it is left out, not copied through the repository around it.
      NodeChildProcess.execFileSync("git", ["init", "--quiet", repository]);
      NodeChildProcess.execFileSync("git", [
        "-C",
        repository,
        "-c",
        "user.name=t",
        "-c",
        "user.email=t@t",
        "commit",
        "--quiet",
        "--allow-empty",
        "-m",
        "outer",
      ]);
      NodeFS.mkdirSync(`${repository}/broken/.git`, { recursive: true });
      NodeFS.writeFileSync(`${repository}/broken/inner.txt`, "inner\n");
      // A Git repository without a first commit has nothing to stage; it does not fail the copy.
      NodeChildProcess.execFileSync("git", ["init", "--quiet", `${repository}/fresh`]);
      NodeFS.writeFileSync(`${repository}/fresh/draft.txt`, "draft\n");
      // Nor a bare Git repository: Git would copy it as plain files.
      NodeChildProcess.execFileSync("git", [
        "init",
        "--bare",
        "--quiet",
        `${repository}/mirror.git`,
      ]);
      yield* checkpoints.captureCheckpoint({ cwd: repository, checkpointRef: ref("v") });
      const withNested = yield* checkpoints.diffCheckpoints({
        cwd: repository,
        fromCheckpointRef: ref("0"),
        toCheckpointRef: ref("v"),
        ignoreWhitespace: false,
      });
      assert.include(withNested, "b/mine.txt");
      assert.notInclude(withNested, "vendor/");
      assert.notInclude(withNested, "mirror.git/");
      assert.notInclude(withNested, "fresh/");
      assert.notInclude(withNested, "broken/");
      yield* checkpoints.deleteCheckpointRefs({ cwd: repository, checkpointRefs: [ref("v")] });
      NodeFS.rmSync(`${repository}/vendor`, { recursive: true });
      NodeFS.rmSync(`${repository}/mirror.git`, { recursive: true });
      NodeFS.rmSync(`${repository}/fresh`, { recursive: true });
      NodeFS.rmSync(`${repository}/broken`, { recursive: true });
      NodeFS.rmSync(`${repository}/.git`, { recursive: true });
      NodeFS.rmSync(`${repository}/mine.txt`);

      // A project two folders down is saved, and restored, whole: Git stages nothing when an
      // exclusion such as `.kite` lies outside such a path.
      const sub = `${repository}/packages/ui`;
      NodeFS.mkdirSync(sub, { recursive: true });
      NodeFS.writeFileSync(`${sub}/b.txt`, "two\n");
      // An unreadable folder of the VCS's own metadata is never entered.
      NodeFS.mkdirSync(`${repository}/.kite/private`);
      NodeFS.chmodSync(`${repository}/.kite/private`, 0o000);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          if (NodeFS.existsSync(`${repository}/.kite/private`))
            NodeFS.chmodSync(`${repository}/.kite/private`, 0o755);
        }),
      );
      yield* checkpoints.captureCheckpoint({ cwd: repository, checkpointRef: ref("p") });
      yield* checkpoints.deleteCheckpointRefs({ cwd: repository, checkpointRefs: [ref("p")] });
      yield* checkpoints.captureCheckpoint({ cwd: sub, checkpointRef: ref("s") });
      NodeFS.writeFileSync(`${sub}/b.txt`, "changed\n");
      assert.isTrue(yield* checkpoints.verifyRestorable!({ cwd: sub, checkpointRef: ref("s") }));
      yield* checkpoints.restoreCheckpoint({ cwd: sub, checkpointRef: ref("s") });
      assert.strictEqual(NodeFS.readFileSync(`${sub}/b.txt`, "utf8"), "two\n");
      NodeFS.chmodSync(`${repository}/.kite/private`, 0o755);
      NodeFS.rmSync(`${repository}/.kite/private`, { recursive: true });
      yield* checkpoints.deleteCheckpointRefs({ cwd: sub, checkpointRefs: [ref("s")] });
      NodeFS.rmSync(`${repository}/packages`, { recursive: true });

      // A Git repository made inside since is saved as its commit alone, so it is never removed.
      const tool = `${repository}/vendor/tool`;
      NodeFS.mkdirSync(tool, { recursive: true });
      for (const args of [
        ["init", "-q", "-b", "main"],
        ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "--allow-empty", "-m", "x"],
      ])
        NodeChildProcess.execFileSync("git", args, { cwd: tool });
      yield* checkpoints.captureCheckpoint({ cwd: repository, checkpointRef: ref("3") });
      yield* checkpoints.restoreCheckpoint({ cwd: repository, checkpointRef: ref("0") });
      assert.isTrue(NodeFS.existsSync(`${tool}/.git/HEAD`));
      NodeFS.rmSync(`${repository}/vendor`, { recursive: true });

      // Nor is one inside a folder that stands where the snapshot has a file.
      NodeFS.writeFileSync(`${repository}/bundle`, "saved\n");
      yield* checkpoints.captureCheckpoint({ cwd: repository, checkpointRef: ref("4") });
      NodeFS.rmSync(`${repository}/bundle`);
      NodeFS.mkdirSync(`${repository}/bundle/child`, { recursive: true });
      NodeChildProcess.execFileSync("git", ["init", "-q"], { cwd: `${repository}/bundle/child` });
      NodeFS.writeFileSync(`${repository}/bundle/child/work.txt`, "work\n");
      for (const excludePaths of [[], ["bundle/child"]]) {
        const restore = { cwd: repository, checkpointRef: ref("4"), excludePaths };
        assert.isTrue(yield* refuses(checkpoints.verifyRestorable!(restore)));
        yield* checkpoints.restoreCheckpoint(restore).pipe(Effect.flip);
        assert.isTrue(NodeFS.existsSync(`${repository}/bundle/child/work.txt`));
      }
      NodeFS.rmSync(`${repository}/bundle`, { recursive: true });

      // Nor are files the snapshot has written into a repository made where they were since, or
      // over one that now stands where the snapshot has a file.
      for (const [file, repositoryFolder] of [
        ["one/two/tool/main.txt", "one/two/tool"],
        ["solo", "solo"],
      ] as const) {
        NodeFS.mkdirSync(`${repository}/${file.split("/").slice(0, -1).join("/")}`, {
          recursive: true,
        });
        NodeFS.writeFileSync(`${repository}/${file}`, "saved\n");
        yield* checkpoints.captureCheckpoint({ cwd: repository, checkpointRef: ref("4") });
        if (file === repositoryFolder) NodeFS.rmSync(`${repository}/${file}`);
        NodeFS.mkdirSync(`${repository}/${repositoryFolder}`, { recursive: true });
        const work = `${repository}/${repositoryFolder}/${file === repositoryFolder ? "work.txt" : "main.txt"}`;
        NodeFS.writeFileSync(work, "work\n");
        for (const args of [
          ["init", "-q", "-b", "main"],
          ["add", "."],
          ["-c", "user.email=t@t", "-c", "user.name=t", "commit", "-q", "-m", "x"],
        ])
          NodeChildProcess.execFileSync("git", args, { cwd: `${repository}/${repositoryFolder}` });
        NodeFS.writeFileSync(work, "local\n");
        const restore = { cwd: repository, checkpointRef: ref("4") };
        assert.isTrue(yield* refuses(checkpoints.verifyRestorable!(restore)), file);
        yield* checkpoints.restoreCheckpoint(restore).pipe(Effect.flip);
        assert.strictEqual(NodeFS.readFileSync(work, "utf8"), "local\n");
        NodeFS.rmSync(`${repository}/${file.split("/")[0]}`, { recursive: true });
      }

      // A folder that has its own checkpoints now keeps its files, though this snapshot has them.
      NodeFS.writeFileSync(`${repository}/sub/b.txt`, "changed\n");
      yield* checkpoints.restoreCheckpoint({
        cwd: repository,
        checkpointRef: ref("0"),
        excludePaths: ["sub"],
      });
      assert.strictEqual(NodeFS.readFileSync(`${repository}/sub/b.txt`, "utf8"), "changed\n");

      // Cleanup finds a deleted thread's checkpoints by their names, and deleting them through
      // the driver forgets them.
      const prefixes = new Set(["refs/t3/checkpoints/test/"]);
      const recorded = pluginCheckpointsWithPrefixes(prefixes).pipe(
        Effect.provideService(SqlClient.SqlClient, sql),
      );
      const owned = yield* recorded;
      assert.sameMembers(
        owned.map((record) => record.checkpointRef),
        ["0", "1", "2", "3", "4"].map(ref),
      );
      // Even after cleanup removed the checkout itself.
      NodeFS.renameSync(repository, `${repository}-gone`);
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => NodeFS.renameSync(`${repository}-gone`, repository)),
      );
      const shadows = NodeFS.readdirSync(`${home}`, { recursive: true })
        .map(String)
        .filter((entry) => /vcs-plugin-checkpoints[\\/][^\\/]+\.git$/.test(entry));
      assert.lengthOf(shadows, 1);
      const shadowGit = (...args: string[]) =>
        NodeChildProcess.execFileSync("git", [`--git-dir=${home}/${shadows[0]}`, ...args], {
          encoding: "utf8",
        });
      // A ref Git cannot delete now still loses its record: a record kept for a retry would read
      // as a checkpoint still there, such as an earlier rewind's.
      const locked = `${home}/${shadows[0]}/${owned[0]!.checkpointRef}.lock`;
      NodeFS.writeFileSync(locked, "");
      yield* checkpoints.deleteCheckpointRefs({
        cwd: owned[0]!.repositoryRoot,
        checkpointRefs: [CheckpointRef.make(owned[0]!.checkpointRef)],
      });
      assert.lengthOf(yield* recorded, owned.length - 1);
      NodeFS.rmSync(locked);
      // The ref it left keeps only its own objects.
      shadowGit("update-ref", "-d", owned[0]!.checkpointRef);
      // Past Git's threshold, deleting snapshots lets Git collect those older than two weeks.
      // A user's `gc.pruneExpire=now` does not shorten that: a capture's fresh objects stay.
      shadowGit("config", "gc.autoDetach", "false");
      shadowGit("config", "gc.pruneExpire", "now");
      const snapshot = shadowGit("for-each-ref", "--format=%(objectname)", "refs/t3/")
        .split("\n")
        .find(Boolean)!;
      const objects = `${home}/${shadows[0]}/objects`;
      // 2000-01-01, in seconds: long past any grace period.
      const weeksAgo = 946_684_800;
      for (const entry of NodeFS.readdirSync(objects, { recursive: true }).map(String))
        if (/^[0-9a-f]{2}[\\/][0-9a-f]{38}$/.test(entry))
          NodeFS.utimesSync(`${objects}/${entry}`, weeksAgo, weeksAgo);
      // Git estimates loose objects from the `17/` folder alone: 28 there read as over 6700, the
      // threshold the store names, since the server's own Git config turns automatic gc off.
      const blobId = (text: string) =>
        NodeCrypto.createHash("sha1")
          .update(`blob ${Buffer.byteLength(text)}\0${text}`)
          .digest("hex");
      const fresh: string[] = [];
      for (let seed = 0; fresh.length < 28; seed++) {
        if (!blobId(`seed ${seed}`).startsWith("17")) continue;
        fresh.push(
          NodeChildProcess.execFileSync(
            "git",
            [`--git-dir=${home}/${shadows[0]}`, "hash-object", "-w", "--stdin"],
            { input: `seed ${seed}`, encoding: "utf8" },
          ).trim(),
        );
      }
      yield* checkpoints.deleteCheckpointRefs({
        cwd: owned[0]!.repositoryRoot,
        checkpointRefs: owned.map((record) => CheckpointRef.make(record.checkpointRef)),
      });
      assert.isEmpty(yield* recorded);
      assert.strictEqual(shadowGit("for-each-ref", "refs/t3/"), "");
      const exists = (id: string) => {
        try {
          shadowGit("cat-file", "-e", id);
          return true;
        } catch {
          return false;
        }
      };
      assert.isFalse(exists(snapshot));
      for (const id of fresh) assert.isTrue(exists(id));
    }).pipe(Effect.provide(layer), Effect.scoped),
  );
});

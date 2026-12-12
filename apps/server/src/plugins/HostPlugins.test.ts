// oxlint-disable effecttsgo/node-builtin-import -- Fixtures write plugin folders and repositories.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";

import * as PlatformNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { SourceControlProviderKind } from "@t3tools/contracts";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import { sourceControlDefinitions } from "../sourceControl/sourceControlDefinitions.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as VcsProjectConfig from "../vcs/VcsProjectConfig.ts";
import { HostPluginDrivers } from "./HostPluginDrivers.ts";
import * as PluginChangeRequests from "./PluginChangeRequests.ts";
import { makePluginPullRequestProvider } from "./PluginPullRequestProvider.ts";
import { makePluginRepositoryIdentity } from "./pluginRepositoryIdentity.ts";
import * as PluginService from "./PluginService.ts";
import { readManifest } from "./pluginManifest.ts";
import {
  fakeCalls,
  FAKE_HOST_AUTHORING_HINT,
  fakeChangeRequest,
  makeFakeRepository,
  setFakeChangeRequestFields,
  setFakeChangeRequestState,
  setFakeChangeRequestTitle,
  setFakeListedChangeRequests,
  writeFakeHostPlugin,
  writeFakeVcsPlugin,
  removeFakeChangeRequestBranch,
  type FakeHostPluginOptions,
} from "./testing/fakeVcsPlugin.ts";
import * as Path from "effect/Path";

const PERCH = SourceControlProviderKind.make("perch");

/** A T3 home with Kite and the Perch host imported, and the services that read hosts. */
const setup = Effect.fn("test.setup")(function* (
  host: FakeHostPluginOptions = {},
  settings: Parameters<typeof ServerSettings.ServerSettingsService.layerTest>[0] = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const temp = (prefix: string) =>
    fs.makeTempDirectoryScoped({ prefix }).pipe(Effect.flatMap(fs.realPath));
  const home = yield* temp("t3-host-plugins-home-");
  const pluginLayer = PluginService.layer.pipe(
    Layer.provide(VcsProcess.layer),
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provide(ServerSettings.ServerSettingsService.layerTest(settings)),
    Layer.provide(ServerConfig.layerTest(home, home)),
  );
  const registryLayer = VcsDriverRegistry.layer.pipe(
    Layer.provide(Layer.mergeAll(VcsProjectConfig.layer, VcsProcess.layer)),
    Layer.provideMerge(pluginLayer),
  );
  const providersLayer = Layer.effect(
    SourceControlProviderRegistry.SourceControlProviderRegistry,
    SourceControlProviderRegistry.makeWithProviders([]),
  ).pipe(
    Layer.provide(TestSourceControlHost.layer()),
    Layer.provide(ServerSettings.ServerSettingsService.layerTest()),
    Layer.provide(ServerConfig.layerTest(home, home)),
    Layer.provideMerge(registryLayer),
  );
  const context = yield* Layer.build(
    PluginChangeRequests.layer.pipe(Layer.provideMerge(providersLayer)),
  );
  const plugins = Context.get(context, PluginService.PluginService);
  yield* plugins.importFolder(
    writeFakeVcsPlugin(yield* temp("t3-kite-source-"), { remotes: true }),
  );
  const imported = yield* plugins.importFolder(
    writeFakeHostPlugin(yield* temp("t3-perch-source-"), host),
  );
  const repository = makeFakeRepository(yield* temp("t3-kite-repo-"), { "a.txt": "one\n" });
  NodeFS.writeFileSync(`${repository}/.kite/remote`, "kite://nest\n");
  return {
    context,
    home,
    imported,
    plugins,
    repository,
    installed: `${home}/plugins/perch`,
    temp,
    providers: Context.get(context, SourceControlProviderRegistry.SourceControlProviderRegistry),
    changeRequests: Context.get(context, PluginChangeRequests.PluginChangeRequests),
    hosts: Context.get(context, HostPluginDrivers),
  };
});

/**
 * The staging folder of an import whose held check has started, found by the folder's change
 * events rather than a timer.
 */
const stagedCheckStarted = (pluginsDirectory: string) =>
  Effect.callback<string>((resume) => {
    const started = () =>
      NodeFS.readdirSync(pluginsDirectory)
        .filter((name) => name.startsWith(".import-"))
        .map((name) => `${pluginsDirectory}/${name}`)
        .find((folder) => NodeFS.existsSync(`${folder}/check-started`));
    const check = () => {
      const folder = started();
      if (folder === undefined) return;
      watcher.close();
      resume(Effect.succeed(folder));
    };
    const watcher = NodeFS.watch(pluginsDirectory, { recursive: true }, check);
    check();
    return Effect.sync(() => watcher.close());
  });

const layer = Layer.merge(NodeServices.layer, PlatformNodeCrypto.layer);
const run = <A, E>(
  effect: Effect.Effect<A, E, Layer.Success<typeof layer> | Scope.Scope>,
): Effect.Effect<A, E> => effect.pipe(Effect.scoped, Effect.provide(layer));

describe("host plugins", () => {
  it.live("imports a host plugin and adds its host to the server's definitions", () =>
    run(
      Effect.gen(function* () {
        const { home, imported, hosts, plugins } = yield* setup();
        // Hosts are listed apart, so a client older than them still reads the VCS plugins.
        assert.deepStrictEqual(
          imported.plugins.map((plugin) => plugin.id),
          ["kite"],
        );
        const summary = imported.hosts?.find((plugin) => plugin.id === "perch");
        assert.deepInclude(summary, {
          kind: "host",
          status: "available",
          version: "0.4.0",
          // The account its check names, for Settings to show who is signed in.
          account: "wren",
        });
        assert.include(summary?.host?.changeRequestIconSvg ?? "", "<svg");
        assert.strictEqual(hosts.entries()[0]?.authoringHint, FAKE_HOST_AUTHORING_HINT);
        assert.strictEqual(sourceControlDefinitions.find("perch")?.label, "Perch");
        assert.strictEqual(
          sourceControlDefinitions.parseChangeRequestUrl("https://perch.example/nest/review/7")
            ?.definition.kind,
          PERCH,
        );
        // Its id is taken: a VCS plugin named the same would replace it, so it is refused.
        const fs = yield* FileSystem.FileSystem;
        const clash = yield* plugins
          .importFolder(writeFakeVcsPlugin(yield* fs.makeTempDirectoryScoped(), { id: "perch" }))
          .pipe(Effect.flip);
        assert.include(clash.detail, 'A host plugin with the id "perch" is installed');
        // Each list in Settings imports its own kind and names where the other one goes.
        const wrongList = yield* plugins
          .importFolder(writeFakeHostPlugin(yield* fs.makeTempDirectoryScoped()), "vcs")
          .pipe(Effect.flip);
        assert.include(wrongList.detail, "Import it under Source control providers");
        const otherList = yield* plugins
          .importFolder(writeFakeVcsPlugin(yield* fs.makeTempDirectoryScoped()), "host")
          .pipe(Effect.flip);
        assert.include(otherList.detail, "Import it under Version Control");
        // One host name is one host: a second plugin for it would share its links and settings.
        const sameHost = yield* plugins
          .importFolder(writeFakeHostPlugin(yield* fs.makeTempDirectoryScoped(), { id: "roost" }))
          .pipe(Effect.flip);
        assert.include(sameHost.detail, "perch.example is already the host of the Perch plugin");
        // Nor by editing an installed manifest in place and checking it again.
        yield* plugins.importFolder(
          writeFakeHostPlugin(yield* fs.makeTempDirectoryScoped(), {
            id: "roost",
            extraManifest: { webUrl: "https://roost.example" },
          }),
        );
        const roost = `${home}/plugins/roost/plugin.json`;
        NodeFS.writeFileSync(
          roost,
          NodeFS.readFileSync(roost, "utf8").replace("roost.example", "perch.example"),
        );
        const rechecked = yield* plugins.recheck("roost");
        assert.deepInclude(
          rechecked.hosts?.find((plugin) => plugin.id === "roost"),
          { status: "invalid" },
        );
        assert.isUndefined(sourceControlDefinitions.find("roost"));
        yield* plugins.remove("roost");
        // Turned off, the host is gone from the definitions; removed, from the list too.
        yield* plugins.setEnabled("perch", false);
        assert.isUndefined(sourceControlDefinitions.find("perch"));
        yield* plugins.setEnabled("perch", true);
        assert.isDefined(sourceControlDefinitions.find("perch"));
        const left = yield* plugins.remove("perch");
        assert.deepStrictEqual(
          left.plugins.map((plugin) => plugin.id),
          ["kite"],
        );
        assert.isUndefined(left.hosts);
        assert.isUndefined(sourceControlDefinitions.find("perch"));
      }),
    ),
  );

  it.live("refuses a manifest that takes a built-in host's id or has a bad link template", () =>
    run(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const directory = yield* fs.makeTempDirectoryScoped();
        const errors = (options: FakeHostPluginOptions) =>
          readManifest(fs, path, writeFakeHostPlugin(directory, options)).pipe(
            Effect.map((read) => read.errors),
          );
        // Commands that take no remote group, for a manifest whose pattern has none.
        const noGroup = {
          commands: { findByBranch: ["./bin/perch.mjs", "find", "{remoteBranch}"] },
        };
        assert.deepStrictEqual(yield* errors({ id: "github" }), ['id: "github" is reserved.']);
        assert.deepStrictEqual(yield* errors({ remoteMatch: "(" }), [
          "commands.createChangeRequest: {repository} is not available here.",
          "remotes.match: is not a valid regular expression.",
        ]);
        assert.deepStrictEqual(
          yield* errors({ changeRequestUrl: "https://elsewhere.example/{owner}/{number}" }),
          [
            "changeRequestUrl: {owner} is not available here.",
            "changeRequestUrl: must start with {webUrl} and contain {number}.",
          ],
        );
        assert.deepStrictEqual(
          yield* errors({ extraManifest: { body: { authoringHint: "../hint.md" } } }),
          ["body.authoringHint: must be an .md file inside the plugin folder."],
        );
        assert.deepStrictEqual(
          yield* errors({
            extraManifest: {
              commands: { findByNumber: ["./bin/perch.mjs", "find-number", "{repository}"] },
            },
          }),
          ["commands.findByNumber: must take {number}."],
        );
        // A watch reads checks with the change request's state and head.
        assert.deepStrictEqual(
          yield* errors({
            extraManifest: {
              commands: {
                listChecks: ["./bin/perch.mjs", "list-checks"],
                listComments: ["./bin/perch.mjs", "list-comments"],
              },
            },
          }),
          [
            "commands.listChecks: must take {number}.",
            "commands.listChecks: needs commands.findByNumber.",
            "commands.listComments: must take {number}.",
            "commands.listComments: needs commands.findByNumber.",
          ],
        );
        // Ready and a merge read the change request first; a merge takes a method the host lists.
        assert.deepStrictEqual(
          yield* errors({
            extraManifest: {
              commands: {
                markReady: ["./bin/perch.mjs", "ready"],
                mergeChangeRequest: ["./bin/perch.mjs", "merge", "{number}"],
              },
            },
          }),
          [
            "commands.markReady: must take {number}.",
            "commands.mergeChangeRequest: must take {number} and {method}.",
            "commands.mergeChangeRequest: needs merge.methods, the methods the host takes.",
            "commands.markReady: needs commands.findByNumber.",
            "commands.mergeChangeRequest: needs commands.findByNumber.",
          ],
        );
        // A list reads the page's state and involvement; what it applies reaches it as a file.
        assert.deepStrictEqual(
          yield* errors({
            extraManifest: {
              commands: { listChangeRequests: ["./bin/perch.mjs", "list", "{state}"] },
              list: { filters: ["author"] },
            },
          }),
          [
            "commands.listChangeRequests: must take {state} and {involvement}.",
            "commands.listChangeRequests: must take {filtersFile} to apply list.filters or list.search.",
          ],
        );
        assert.deepStrictEqual(
          yield* errors({
            extraManifest: {
              list: { search: true },
              commands: { listLabels: ["./bin/perch.mjs", "labels", "{limit}"] },
            },
          }),
          [
            "list: needs commands.listChangeRequests.",
            "commands.listLabels: must take {query}.",
            "commands.listLabels: needs commands.listChangeRequests.",
          ],
        );
        // Index commands read their request from a file, and a file's link names the file.
        assert.deepStrictEqual(
          yield* errors({
            extraManifest: {
              commands: {
                searchEntries: ["./bin/perch.mjs", "search-entries", "{query}"],
                searchContents: ["./bin/perch.mjs", "search-contents"],
                readFileAtRef: ["./bin/perch.mjs", "read", "{path}"],
              },
              fileUrl: "{webUrl}/{owner}/files/{path}?line={line}",
            },
          }),
          [
            "commands.searchEntries: {query} is not available here.",
            "commands.searchEntries: must take {requestFile}.",
            "commands.searchContents: must take {requestFile}.",
            "commands.readFileAtRef: must take {path} and {ref}.",
            "fileUrl: {owner} is not available here.",
            "fileUrl: must start with {webUrl} and contain {path} and {ref}.",
            "fileUrl: {line} must come after a #.",
          ],
        );
        assert.deepStrictEqual(
          yield* errors({
            extraManifest: {
              commands: { searchContents: ["./bin/perch.mjs", "search-contents", "{requestFile}"] },
            },
          }),
          ["commands: a search command needs commands.readFileAtRef or fileUrl."],
        );
        // A group that could never be a placeholder, a host T3 Code ships, and templates whose
        // own links would not read back.
        for (const group of ["repo_id", "репозиторий"])
          assert.deepStrictEqual(yield* errors({ remoteMatch: `^kite://(?<${group}>.+)$` }), [
            "commands.createChangeRequest: {repository} is not available here.",
            `remotes.match: name the group "${group}" with letters only.`,
            'changeRequestUrl: {repository} needs a group named "repository" in remotes.match.',
          ]);
        assert.deepStrictEqual(yield* errors({ remoteMatch: "^kite://", extraManifest: noGroup }), [
          'changeRequestUrl: {repository} needs a group named "repository" in remotes.match.',
        ]);
        // A built-in host answers for its subdomains too.
        for (const host of ["github.com", "www.github.com"])
          assert.deepStrictEqual(yield* errors({ extraManifest: { webUrl: `https://${host}` } }), [
            `webUrl: ${host} is a host T3 Code already ships.`,
          ]);
        for (const changeRequestUrl of [
          "{webUrl}/#/review/{number}",
          "{webUrl}/review/{{draft}}/{number}",
          "{webUrl}/{repository}{number}",
          "{webUrl}/r/{number}{repository}",
        ])
          assert.deepStrictEqual(yield* errors({ changeRequestUrl }), [
            "changeRequestUrl: T3 Code cannot read back the links this builds. Keep {number} and {repository} in the path or the query, apart from each other.",
          ]);
      }),
    ),
  );

  it.live("serves a VCS plugin's repository through the remote its plugin lists", () =>
    run(
      Effect.gen(function* () {
        const { context, plugins, providers, repository, temp } = yield* setup();
        // Another host claims the same remotes but serves only Git, and is asked first.
        yield* plugins.remove("perch");
        yield* plugins.importFolder(
          writeFakeHostPlugin(yield* temp("t3-alpha-source-"), {
            id: "alpha",
            vcs: ["git"],
            extraManifest: { webUrl: "https://alpha.example" },
          }),
        );
        yield* plugins.importFolder(writeFakeHostPlugin(yield* temp("t3-perch-again-")));
        assert.strictEqual(sourceControlDefinitions.recognizeRemote("kite://nest")?.kind, "alpha");
        const handle = yield* providers.resolveHandle({ cwd: repository });
        assert.deepInclude(handle.context, { remoteName: "origin", remoteUrl: "kite://nest" });
        assert.strictEqual(handle.provider.kind, PERCH);
        const identity = yield* (yield* makePluginRepositoryIdentity.pipe(Effect.provide(context)))(
          repository,
        );
        assert.deepInclude(identity, {
          canonicalKey: "perch.example/nest",
          displayName: "nest",
          provider: PERCH,
        });
        // A repository whose remote the host does not claim has no host.
        NodeFS.writeFileSync(`${repository}/.kite/remote`, "other://nest\n");
        const fs = yield* FileSystem.FileSystem;
        const elsewhere = makeFakeRepository(
          yield* fs.realPath(yield* fs.makeTempDirectoryScoped()),
          { "a.txt": "one\n" },
        );
        NodeFS.writeFileSync(`${elsewhere}/.kite/remote`, "other://nest\n");
        assert.isNull((yield* providers.resolveHandle({ cwd: elsewhere })).context);
      }),
    ),
  );

  it.live("keeps the checkout of a VCS plugin that is off from the Git repository around it", () =>
    run(
      Effect.gen(function* () {
        const { changeRequests, plugins, temp } = yield* setup();
        const outer = yield* temp("t3-outer-git-");
        NodeChildProcess.execFileSync("git", ["init", "-q", outer]);
        const nested = makeFakeRepository(`${outer}/nested`, { "a.txt": "one\n" });
        const withheld = (cwd: string) => changeRequests.withheldFromGit(cwd);
        // While the plugin answers, the checkout goes to it and nothing is asked of Git.
        assert.isTrue(yield* changeRequests.handles(nested));
        yield* plugins.setEnabled("kite", false);
        assert.isFalse(yield* changeRequests.handles(nested));
        assert.deepStrictEqual(
          [yield* withheld(nested), yield* withheld(`${nested}/.kite`), yield* withheld(outer)],
          [true, true, false],
        );
        // A Git repository inside the checkout is Git's, and so is a folder pinned to Git.
        NodeChildProcess.execFileSync("git", ["init", "-q", `${nested}/vendored`]);
        assert.isFalse(yield* withheld(`${nested}/vendored`));
        NodeFS.mkdirSync(`${nested}/.t3code`);
        NodeFS.writeFileSync(`${nested}/.t3code/vcs.json`, JSON.stringify({ vcsKind: "git" }));
        assert.isFalse(yield* withheld(nested));
        // A folder pinned to another VCS is not Git's on a host that has no plugin for it either.
        const pinned = `${outer}/pinned`;
        NodeFS.mkdirSync(`${pinned}/.t3code`, { recursive: true });
        NodeFS.writeFileSync(`${pinned}/.t3code/vcs.json`, JSON.stringify({ vcsKind: "kite" }));
        yield* plugins.remove("kite");
        assert.deepStrictEqual(
          [yield* withheld(pinned), yield* withheld(`${pinned}/src`), yield* withheld(outer)],
          [true, true, false],
        );
      }),
    ),
  );

  it.effect(
    "lists a VCS plugin's remotes once per checkout until they expire or it is rechecked",
    () =>
      run(
        Effect.gen(function* () {
          const { context, plugins, repository, temp } = yield* setup();
          const registry = Context.get(context, VcsDriverRegistry.VcsDriverRegistry);
          const remotes = (cwd: string) =>
            registry.resolve({ cwd }).pipe(
              Effect.flatMap((handle) => handle.driver.listRemotes(cwd)),
              Effect.map((listed) => listed.remotes.map((remote) => remote.url)),
            );
          const runs = () => fakeCalls(repository).filter((call) => call === "remotes").length;
          const remoteFile = `${repository}/.kite/remote`;

          // Calls at once, from a folder inside the checkout and through a link share one run.
          NodeFS.mkdirSync(`${repository}/src`);
          const alias = `${yield* temp("t3-kite-alias-")}/repo`;
          NodeFS.symlinkSync(repository, alias);
          assert.deepStrictEqual(
            yield* Effect.all([remotes(repository), remotes(`${repository}/src`), remotes(alias)], {
              concurrency: "unbounded",
            }),
            [["kite://nest"], ["kite://nest"], ["kite://nest"]],
          );
          assert.strictEqual(runs(), 1);
          NodeFS.writeFileSync(remoteFile, "kite://moved\n");
          assert.deepStrictEqual(yield* remotes(repository), ["kite://nest"]);
          yield* TestClock.adjust("15 minutes");
          assert.deepStrictEqual(yield* remotes(repository), ["kite://moved"]);
          assert.strictEqual(runs(), 2);

          // A failed run lists none and is not kept.
          NodeFS.rmSync(remoteFile);
          NodeFS.mkdirSync(remoteFile);
          yield* plugins.recheck("kite");
          assert.deepStrictEqual(yield* remotes(repository), []);
          NodeFS.rmdirSync(remoteFile);
          NodeFS.writeFileSync(remoteFile, "kite://nest\n");
          assert.deepStrictEqual(yield* remotes(repository), ["kite://nest"]);
          assert.strictEqual(runs(), 4);

          // Another checkout put at the same path has its own.
          const aside = `${yield* temp("t3-kite-aside-")}/repo`;
          NodeFS.renameSync(repository, aside);
          makeFakeRepository(repository, { "a.txt": "one\n" });
          NodeFS.writeFileSync(remoteFile, "kite://other\n");
          assert.deepStrictEqual(yield* remotes(repository), ["kite://other"]);
          assert.strictEqual(runs(), 1);
          NodeFS.rmSync(repository, { recursive: true });
          NodeFS.renameSync(aside, repository);

          // Turning the plugin off and on reads them again.
          NodeFS.writeFileSync(remoteFile, "kite://moved\n");
          yield* plugins.setEnabled("kite", false);
          yield* plugins.setEnabled("kite", true);
          assert.deepStrictEqual(yield* remotes(repository), ["kite://moved"]);
          assert.strictEqual(runs(), 5);
        }),
      ),
  );

  it.live("serves a Git repository whose remote a host plugin listing git matches", () =>
    run(
      Effect.gen(function* () {
        const { changeRequests, installed, providers, temp } = yield* setup({
          vcs: ["git"],
          findByNumber: true,
          remoteMatch:
            "^(?:https://git\\.perch\\.example/(?:scm/)?|git@git\\.perch\\.example:)(?<repository>.+?)(?:\\.git)?$",
        });
        const git = (cwd: string, ...args: string[]) =>
          NodeChildProcess.execFileSync("git", args, { cwd, stdio: "pipe" });
        const claimed = yield* temp("t3-git-claimed-");
        git(claimed, "init", "-b", "main");
        git(claimed, "remote", "add", "origin", "https://git.perch.example/team/app.git");
        const handle = yield* providers.resolveHandle({ cwd: claimed });
        assert.strictEqual(handle.provider.kind, PERCH);
        const byNumber = () =>
          changeRequests.findByNumber({ cwd: claimed, kind: PERCH, number: 41 });
        assert.deepStrictEqual(yield* byNumber(), { found: null });
        // A remote changed while the host answered may have named another repository's.
        NodeFS.writeFileSync(
          `${installed}/remote-on-find`,
          "https://git.perch.example/team/other.git\n",
        );
        assert.isNull(yield* byNumber());
        git(claimed, "remote", "set-url", "origin", "https://git.perch.example/team/app.git");
        assert.strictEqual(
          sourceControlDefinitions.repositoryKeyFromRemote(
            "https://git.perch.example/team/app.git",
          ),
          "perch.example/team/app",
        );
        // Two spellings of one repository key alike: a branch pushed over SSH is not taken for
        // one in another repository.
        for (const spelling of [
          "https://git.perch.example/scm/team/app.git",
          "git@git.perch.example:team/app.git",
        ])
          assert.strictEqual(
            sourceControlDefinitions.repositoryKeyFromRemote(spelling),
            "perch.example/team/app",
          );
        // Another remote stays with the hosts T3 Code ships.
        const other = yield* temp("t3-git-other-");
        git(other, "init", "-b", "main");
        git(other, "remote", "add", "origin", "https://github.com/acme/app.git");
        assert.strictEqual(
          (yield* providers.resolveHandle({ cwd: other })).context?.provider.kind,
          "github",
        );

        // A plugin whose pattern also matches a shipped host's remotes does not key them: the
        // shipped host is asked first and keeps both the repository and its key.
        const broad = yield* setup({
          vcs: ["git"],
          remoteMatch: "^https://[^/]+/(?<repository>.+?)(?:\\.git)?$",
        });
        assert.strictEqual(
          (yield* broad.providers.resolveHandle({ cwd: other })).context?.provider.kind,
          "github",
        );
        assert.strictEqual(
          sourceControlDefinitions.repositoryKeyFromRemote("https://github.com/Acme/App.git"),
          "github.com/acme/app",
        );
      }),
    ),
  );

  it.live("creates a change request and finds it by branch in each state", () =>
    run(
      Effect.gen(function* () {
        const { changeRequests, installed, repository } = yield* setup();
        NodeFS.writeFileSync(`${repository}/.kite/HEAD`, "feature\n");
        assert.deepStrictEqual(yield* changeRequests.host(repository), {
          provider: { kind: PERCH, name: "Perch", baseUrl: "https://perch.example" },
          repository: "perch\0perch.example/nest",
          creates: true,
        });
        assert.isNull(yield* changeRequests.find({ cwd: repository, branch: "feature" }));

        const created = yield* changeRequests.pushAndCreate({
          cwd: repository,
          title: "Teach kites to land",
          body: "## Summary\n\n- softer landings\n",
        });
        assert.deepStrictEqual(created, {
          status: "created",
          url: "https://perch.example/nest/review/41",
          number: 41,
          baseBranch: "main",
          headBranch: "feature",
          title: "Teach kites to land",
        });
        // The command got the base, the title, the body as a file, and the remote's group.
        assert.deepInclude(fakeChangeRequest(installed, "feature"), {
          base: "main",
          title: "Teach kites to land",
          body: "## Summary\n\n- softer landings\n",
        });
        // A second request returns the one already open instead of opening another.
        const again = yield* changeRequests.pushAndCreate({
          cwd: repository,
          title: "Again",
          body: "",
        });
        assert.deepInclude(again, { status: "opened_existing", number: 41 });

        for (const state of ["open", "merged", "closed"] as const) {
          setFakeChangeRequestState(installed, "feature", state);
          const found = yield* changeRequests.find({
            cwd: repository,
            branch: "feature",
            refresh: true,
          });
          assert.deepInclude(found, {
            number: 41,
            state,
            headRef: "feature",
            baseRef: "main",
            repositoryKey: "perch.example/nest",
          });
        }
        // A host that lists the files gives the totals and their split by what the files are.
        setFakeChangeRequestState(installed, "feature", "closed", [
          { path: "src/landing.ts", additions: 3, deletions: 1 },
          { path: "README.md", additions: 2, deletions: 0 },
        ]);
        assert.deepInclude(
          (yield* changeRequests.find({ cwd: repository, branch: "feature", refresh: true }))
            ?.changes,
          {
            changedFiles: 2,
            additions: 5,
            deletions: 1,
            breakdown: {
              code: { additions: 3, deletions: 1 },
              tests: { additions: 0, deletions: 0 },
              mocks: { additions: 0, deletions: 0 },
              generated: { additions: 0, deletions: 0 },
              docs: { additions: 2, deletions: 0 },
            },
          },
        );
        // A title is saved with its thread and sent to every client, so a runaway one is cut.
        // Cut inside a character written as two code units, it loses the whole character.
        setFakeChangeRequestTitle(installed, "feature", `${"x".repeat(511)}\u{1F426} and on`);
        assert.strictEqual(
          (yield* changeRequests.find({ cwd: repository, branch: "feature", refresh: true }))
            ?.title,
          `${"x".repeat(511)}…`,
        );
        setFakeChangeRequestTitle(installed, "feature", "Teach kites to land");
        yield* changeRequests.find({ cwd: repository, branch: "feature", refresh: true });
        // Without a refresh, a lookup is answered from the last one for a minute.
        setFakeChangeRequestState(installed, "feature", "open");
        assert.strictEqual(
          (yield* changeRequests.find({ cwd: repository, branch: "feature" }))?.state,
          "closed",
        );
        yield* TestClock.adjust("61 seconds");
        assert.strictEqual(
          (yield* changeRequests.find({ cwd: repository, branch: "feature" }))?.state,
          "open",
        );
        // Without `findByNumber`, nothing is read by number, nor checked out.
        assert.isFalse(changeRequests.readsByNumber(PERCH));
        assert.include(
          (yield* changeRequests.read({ cwd: repository, reference: "41" }).pipe(Effect.flip))
            .message,
          "does not offer this",
        );
        assert.isNull(
          yield* changeRequests.findByNumber({ cwd: repository, kind: PERCH, number: 41 }),
        );
      }).pipe(Effect.provide(TestClock.layer())),
    ),
  );

  it.live("finds a change request by its number after its branch is gone", () =>
    run(
      Effect.gen(function* () {
        const { changeRequests, installed, repository } = yield* setup({ findByNumber: true });
        NodeFS.writeFileSync(`${repository}/.kite/HEAD`, "feature\n");
        yield* changeRequests.pushAndCreate({ cwd: repository, title: "Land", body: "" });
        removeFakeChangeRequestBranch(installed, "feature");
        // Times as the host prints them, in any offset, are kept as T3 Code writes times.
        setFakeChangeRequestState(installed, "feature", "merged", undefined, {
          updatedAt: "2026-08-28T13:00:00+01:00",
          mergedAt: "2026-08-28T13:00:00.5+01:00",
        });
        assert.isNull(
          yield* changeRequests.find({ cwd: repository, branch: "feature", refresh: true }),
        );
        assert.isTrue(changeRequests.readsByNumber(PERCH));
        const read = yield* changeRequests.findByNumber({
          cwd: repository,
          kind: PERCH,
          number: 41,
        });
        assert.deepInclude(read?.found, {
          number: 41,
          url: "https://perch.example/nest/review/41",
          state: "merged",
          baseRef: "main",
          updatedAt: "2026-08-28T12:00:00.000Z",
          mergedAt: "2026-08-28T12:00:00.500Z",
          closedAt: null,
          repositoryKey: "perch.example/nest",
          titled: true,
        });
        assert.deepStrictEqual(
          yield* changeRequests.findByNumber({ cwd: repository, kind: PERCH, number: 99 }),
          { found: null },
        );
        // Checking one out reads it by `#number` or by its link, with the branch it is from.
        assert.deepInclude(yield* changeRequests.read({ cwd: repository, reference: "#41" }), {
          number: 41,
          headRefName: "feature",
          isCrossRepository: false,
        });
        const link = "https://perch.example/nest/review/41";
        assert.strictEqual(
          (yield* changeRequests.read({ cwd: repository, reference: link })).number,
          41,
        );
        const unread = (reference: string) =>
          changeRequests.read({ cwd: repository, reference }).pipe(
            Effect.flip,
            Effect.map((error) => error.message),
          );
        assert.include(yield* unread("https://perch.example/other/review/41"), "not a Perch RV");
        assert.include(yield* unread("#99"), "Perch has no RV #99");
        setFakeChangeRequestFields(installed, "feature", { head: null });
        assert.include(yield* unread("41"), "printed no head");
        // A host that prints no title or base by number says so: the link keeps its own.
        const store = `${installed}/changes.json`;
        const changes = JSON.parse(NodeFS.readFileSync(store, "utf8"));
        delete changes.feature.title;
        delete changes.feature.base;
        NodeFS.writeFileSync(store, JSON.stringify(changes));
        assert.deepInclude(
          (yield* changeRequests.findByNumber({ cwd: repository, kind: PERCH, number: 41 }))?.found,
          { title: "RV #41", baseRef: "?", titled: false },
        );
        // Another host's folder is not read by this one.
        assert.isNull(
          yield* changeRequests.findByNumber({
            cwd: repository,
            kind: SourceControlProviderKind.make("other"),
            number: 41,
          }),
        );
      }),
    ),
  );

  it.live("marks a draft ready and merges it through the plugin's commands", () =>
    run(
      Effect.gen(function* () {
        const { changeRequests, hosts, installed, plugins, providers, repository } = yield* setup(
          { findByNumber: true, actions: true },
          { removeAgentCreditsOnMerge: true },
        );
        NodeFS.writeFileSync(`${repository}/.kite/HEAD`, "feature\n");
        yield* changeRequests.pushAndCreate({
          cwd: repository,
          title: "Land",
          body: "Body\n\nCo-Authored-By: Claude <noreply@anthropic.com>\n",
          draft: true,
        });
        // The host writes its merge commit from the description, so the credits never reach it.
        assert.strictEqual(fakeChangeRequest(installed, "feature")?.body, "Body");
        assert.deepInclude(
          yield* changeRequests.find({ cwd: repository, branch: "feature", refresh: true }),
          { isDraft: true, mergeable: false, headSha: "c0ffee41" },
        );
        const entry = hosts.entries().find((candidate) => candidate.kind === PERCH)!;
        const provider = makePluginPullRequestProvider({
          kind: PERCH,
          label: "Perch",
          instance: entry.instance!,
          account: () => null,
          resolveContext: (cwd) =>
            providers.resolveHandle({ cwd }).pipe(
              Effect.map((handle) => handle.context),
              Effect.orElseSucceed(() => null),
            ),
        });
        assert.deepStrictEqual(provider.capabilities.actions, ["ready", "merge"]);
        assert.deepStrictEqual(provider.capabilities.mergeMethods, ["squash", "merge"]);
        const ref = { cwd: repository, repository: "nest", host: "perch.example", number: 41 };
        const calls = () =>
          NodeFS.readFileSync(`${installed}/calls.log`, "utf8")
            .split("\n")
            .filter((line) => /^\["(ready|merge)"/.test(line));
        const refused = (action: "merge", mergeMethod?: "squash" | "rebase") =>
          provider.runAction({ ...ref, action, ...(mergeMethod ? { mergeMethod } : {}) }).pipe(
            Effect.flip,
            Effect.map((error) => error.detail),
          );

        // A draft is not merged, and nothing reaches the host for it.
        assert.include(yield* refused("merge"), "draft");
        yield* provider.runAction({ ...ref, action: "ready" });
        assert.deepInclude(yield* provider.getChangeRequestSummary!(ref), {
          isDraft: false,
          mergeability: "mergeable",
          headSha: "c0ffee41",
          // The branch the host names, which an agent starts a worktree from.
          headBranch: "feature",
        });
        // The host's reason is what the merge is refused with.
        setFakeChangeRequestFields(installed, "feature", {
          mergeable: false,
          mergeBlockedReason: "Required checks have not started",
        });
        assert.strictEqual(yield* refused("merge"), "Required checks have not started");
        // An agent's read gives the reason in place of the checks the plugin does not list.
        assert.deepInclude((yield* provider.getChangeRequest(ref)).checks[0], {
          placeholder: true,
          description: "Required checks have not started",
        });
        setFakeChangeRequestFields(installed, "feature", {
          mergeable: true,
          mergeBlockedReason: undefined,
        });
        assert.include(yield* refused("merge", "rebase"), "rebase");
        // The last read before merging checks the head an agent named, and the repository: the
        // same number in another repository's checkout is another change request.
        const detail = <A, E extends { readonly detail: string }>(effect: Effect.Effect<A, E>) =>
          effect.pipe(
            Effect.flip,
            Effect.map((error) => error.detail),
          );
        assert.include(
          yield* detail(
            provider.runAction({
              ...ref,
              action: "merge",
              mergeMethod: "squash",
              expectedHeadSha: "deadbeef",
            }),
          ),
          "The head is now c0ffee41",
        );
        // Reading again cannot fix that, so a watch counts it towards giving up.
        assert.strictEqual(
          (yield* Effect.flip(provider.getChangeRequest({ ...ref, repository: "other" }))).reason,
          "not-found",
        );
        for (const action of ["merge", "ready"] as const)
          assert.include(
            yield* detail(provider.runAction({ ...ref, repository: "other", action })),
            "not other's",
          );
        // A head pushed after that read is the host's to refuse, and its stderr is the reason.
        NodeFS.writeFileSync(`${installed}/push-on-merge`, "");
        assert.strictEqual(
          yield* detail(provider.runAction({ ...ref, action: "merge", mergeMethod: "squash" })),
          "perch: the head is now c0ffee99",
        );
        setFakeChangeRequestFields(installed, "feature", { headSha: "c0ffee41" });
        yield* provider.runAction({
          ...ref,
          action: "merge",
          mergeMethod: "squash",
          expectedHeadSha: "C0FFEE4",
        });
        assert.deepStrictEqual(calls(), [
          '["ready","41"]',
          '["merge","41","squash","c0ffee41"]',
          '["merge","41","squash","c0ffee41"]',
        ]);
        assert.strictEqual((yield* provider.getChangeRequestSummary!(ref)).state, "merged");
        // Squash-merged, its head is what Delete merged worktrees matches the worktree with.
        assert.deepInclude(
          yield* changeRequests.find({ cwd: repository, branch: "feature", refresh: true }),
          { state: "merged", headSha: "c0ffee41" },
        );
        // Only a checked plugin runs them, so a failed check takes them off clients' rows.
        const perch = () => hosts.entries().find((candidate) => candidate.kind === PERCH)?.data;
        assert.deepStrictEqual(perch()?.actions, ["ready", "merge"]);
        assert.isTrue(perch()?.readsByNumber);
        assert.deepStrictEqual(perch()?.watch, {});
        NodeFS.writeFileSync(`${installed}/check-problem`, "");
        yield* plugins.recheck("perch");
        assert.isUndefined(perch()?.actions);
        assert.isUndefined(perch()?.readsByNumber);
        assert.isUndefined(perch()?.watch);
        assert.deepStrictEqual(perch()?.merge?.methods, ["squash", "merge"]);
      }),
    ),
  );

  it.live("lists change requests through the plugin's command under each involvement", () =>
    run(
      Effect.gen(function* () {
        // It reports neither field but filters by review itself, so only the checks its rows
        // print stay unknown.
        const { hosts, installed, providers, repository } = yield* setup({
          list: true,
          extraManifest: { list: { filters: ["draft", "author", "review"], search: true } },
        });
        setFakeListedChangeRequests(installed, [
          {
            number: 7,
            // Links come from the manifest, as for every other command.
            url: "https://elsewhere.example/7",
            title: "Add feeds",
            state: "open",
            author: { login: "wren", name: "Wren", avatarUrl: "https://perch.example/a/wren.png" },
            head: "feeds",
            base: "main",
            updatedAt: "2026-07-05T10:00:00+02:00",
            createdAt: "2026-07-01T00:00:00Z",
            draft: true,
            review: "approved",
            checks: "passing",
            labels: [{ name: "feature", color: "0e8a16" }],
          },
          {
            number: 8,
            url: "https://perch.example/nest/review/8",
            title: "Tidy nest",
            state: "open",
            author: { login: "robin" },
            head: "tidy",
            base: "main",
            updatedAt: "2026-07-04T00:00:00Z",
            reviewRequested: true,
            review: "none",
            coauthors: ["wren"],
            paths: ["docs/nest.md"],
          },
          {
            number: 9,
            url: "https://perch.example/nest/review/9",
            title: "Old work",
            state: "merged",
            author: { login: "robin" },
            head: "old",
            base: "main",
            updatedAt: "2026-07-03T00:00:00Z",
          },
          {
            number: 10,
            url: "https://perch.example/nest/review/10",
            title: "Fix search",
            state: "open",
            author: { login: "jay" },
            head: "search",
            base: "main",
            updatedAt: "2026-07-02T00:00:00Z",
            reviewers: ["wren"],
            paths: ["docs-site/index.md"],
          },
          {
            number: 11,
            url: "https://perch.example/nest/review/11",
            title: "Sketch roosts",
            state: "open",
            author: { login: "jay" },
            head: "roosts",
            base: "main",
            updatedAt: "2026-07-01T00:00:00Z",
            draft: true,
            quietDraft: true,
          },
        ]);
        const entry = hosts.entries().find((candidate) => candidate.kind === PERCH)!;
        const provider = (account: string | null) =>
          makePluginPullRequestProvider({
            kind: PERCH,
            label: "Perch",
            instance: entry.instance!,
            account: () => account,
            resolveContext: (cwd) =>
              providers.resolveHandle({ cwd }).pipe(
                Effect.map((handle) => handle.context),
                Effect.orElseSucceed(() => null),
              ),
          });
        const perch = provider(entry.account);
        assert.strictEqual(yield* perch.getViewer({ cwd: repository }), "wren");
        assert.deepStrictEqual(perch.hostPlugin, {
          reads: false,
          lists: true,
          appliesFilters: ["draft", "author", "review"],
          listsByPath: true,
          unreported: ["checks"],
        });
        assert.isTrue(perch.capabilities.search);
        const list = (input: Partial<Parameters<typeof perch.listChangeRequests>[0]> = {}) =>
          perch.listChangeRequests({
            cwd: repository,
            repository: "nest",
            host: "perch.example",
            state: "open",
            involvement: "all",
            viewer: "wren",
            limit: 50,
            ...input,
          });
        const numbers = (page: { readonly items: ReadonlyArray<{ readonly number: number }> }) =>
          page.items.map((item) => item.number);

        const open = yield* list();
        assert.deepStrictEqual(numbers(open), [7, 8, 10, 11]);
        // A full row, and one with only the fields a row needs: those columns stay empty.
        assert.deepStrictEqual(open.items.slice(0, 2), [
          {
            number: 7,
            title: "Add feeds",
            url: "https://perch.example/nest/review/7",
            author: { login: "wren", name: "Wren", avatarUrl: "https://perch.example/a/wren.png" },
            headBranch: "feeds",
            baseBranch: "main",
            state: "open",
            isDraft: true,
            mergeability: "unknown",
            additions: 0,
            deletions: 0,
            createdAt: "2026-07-01T00:00:00.000Z",
            updatedAt: "2026-07-05T08:00:00.000Z",
            reviewRequestLogins: [],
            labels: [{ name: "feature", color: "0e8a16" }],
            reviewDecision: "approved",
          },
          {
            number: 8,
            title: "Tidy nest",
            url: "https://perch.example/nest/review/8",
            author: { login: "robin", name: null, avatarUrl: null },
            headBranch: "tidy",
            baseBranch: "main",
            state: "open",
            isDraft: false,
            mergeability: "unknown",
            additions: 0,
            deletions: 0,
            createdAt: "2026-07-04T00:00:00.000Z",
            updatedAt: "2026-07-04T00:00:00.000Z",
            reviewRequestLogins: ["wren"],
            labels: [],
            reviewDecision: null,
          },
        ]);
        assert.isFalse(open.truncated);
        // The command reads the state and involvement; the account is the one `check` reports.
        // A row listed as waiting for the account's review is one, whether or not it says so.
        const reviewing = yield* list({ involvement: "reviewing" });
        assert.deepStrictEqual(numbers(reviewing), [8, 10]);
        assert.deepStrictEqual(reviewing.items[1]?.reviewRequestLogins, ["wren"]);
        assert.deepStrictEqual(numbers(yield* list({ involvement: "authored" })), [7]);
        assert.deepStrictEqual(numbers(yield* list({ state: "merged" })), [9]);
        assert.deepStrictEqual(numbers(yield* list({ state: "all" })), [7, 8, 9, 10, 11]);
        // Under the draft filter it applies, a row that leaves `draft` out is one.
        const drafts = yield* list({ filters: { draft: "only" } });
        assert.deepStrictEqual(numbers(drafts), [7, 11]);
        assert.isTrue(drafts.items[1]?.isDraft);

        // The filters reach it as a file, `@me` as the account, so it applies those it names with
        // the host's meaning: its author filter also matches a coauthor.
        const filtersSent = () =>
          NodeFS.readFileSync(`${installed}/calls.log`, "utf8")
            .split("\n")
            .filter((line) => line.startsWith('["list-filters"'))
            .map((line) => JSON.parse(line)[1]);
        assert.deepStrictEqual(numbers(yield* list({ filters: { author: "@me" } })), [7, 8]);
        assert.deepStrictEqual(numbers(yield* list({ query: "search" })), [10]);
        assert.deepStrictEqual(
          numbers(yield* list({ filters: { draft: "hide", labels: [["feature"]] } })),
          [8, 10],
        );
        assert.deepStrictEqual(filtersSent().slice(-3), [
          { author: "wren" },
          { query: "search" },
          { draft: "hide", labels: [["feature"]] },
        ]);

        // A page names where the next one starts, and gets it back.
        const first = yield* list({ limit: 2 });
        assert.deepStrictEqual(numbers(first), [7, 8]);
        assert.deepInclude(first, { truncated: true, continues: true, resumeAfter: "2" });
        const second = yield* list({
          limit: 2,
          cursor: { updatedBefore: "2026-07-04T00:00:00.000Z", delivered: 2, resumeAfter: "2" },
        });
        assert.deepStrictEqual(numbers(second), [10, 11]);
        assert.isFalse(second.truncated);

        // A folder's list holds the rows inside it, not those of a folder named alike.
        assert.deepStrictEqual(numbers(yield* list({ path: "docs" })), [8]);
        // The label filter searches the host's labels.
        const labels = yield* perch.listRepositoryLabels!({
          cwd: repository,
          repository: "nest",
          host: "perch.example",
          query: "FEAT",
        });
        assert.deepStrictEqual(labels, {
          items: [{ name: "feature", color: "0e8a16" }],
          truncated: false,
        });

        // A failed list names the command and the plugin's reason beside the project.
        NodeFS.writeFileSync(`${installed}/list-throttled`, "");
        const throttled = yield* list().pipe(Effect.flip);
        assert.strictEqual(
          throttled.accessHint,
          "The Perch plugin's listChangeRequests failed: perch: too many requests, try again in a minute",
        );
        NodeFS.rmSync(`${installed}/list-throttled`);

        // Without an account from `check`, the list cannot say whose pull requests are whose.
        const signedOut = yield* provider(null).getViewer({ cwd: repository }).pipe(Effect.flip);
        assert.strictEqual(signedOut.reason, "unauthenticated");
      }),
    ),
  );

  it.live("leaves a host off the page while its plugin has no list command", () =>
    run(
      Effect.gen(function* () {
        const { hosts, repository } = yield* setup({ findByNumber: true, actions: true });
        const entry = hosts.entries().find((candidate) => candidate.kind === PERCH)!;
        assert.isNull(entry.instance!.listChangeRequests);
        const provider = makePluginPullRequestProvider({
          kind: PERCH,
          label: "Perch",
          instance: entry.instance!,
          account: () => entry.account,
          resolveContext: () => Effect.succeed(null),
        });
        assert.deepStrictEqual(provider.hostPlugin, {
          reads: true,
          lists: false,
          appliesFilters: [],
          listsByPath: false,
          unreported: ["review", "checks"],
        });
        assert.isUndefined(provider.listRepositoryLabels);
        assert.isFalse(provider.capabilities.search);
        const refused = yield* provider
          .listChangeRequests({
            cwd: repository,
            repository: "nest",
            host: "perch.example",
            state: "open",
            involvement: "all",
            viewer: "wren",
            limit: 50,
          })
          .pipe(Effect.flip);
        assert.include(refused.detail, "does not offer this");
      }),
    ),
  );

  it.live("reads an open change request's checks, comments and conflicts for a watch", () =>
    run(
      Effect.gen(function* () {
        const { changeRequests, hosts, installed, providers, repository } = yield* setup({
          findByNumber: true,
          checks: true,
          comments: true,
          extraManifest: { lookup: { conflicting: true } },
        });
        NodeFS.writeFileSync(`${repository}/.kite/HEAD`, "feature\n");
        yield* changeRequests.pushAndCreate({ cwd: repository, title: "Land", body: "Body" });
        const entry = hosts.entries().find((candidate) => candidate.kind === PERCH)!;
        assert.deepStrictEqual(entry.data.watch, {
          checks: true,
          comments: true,
          conflicts: true,
        });
        const provider = makePluginPullRequestProvider({
          kind: PERCH,
          label: "Perch",
          instance: entry.instance!,
          account: () => entry.account,
          resolveContext: (cwd) =>
            providers.resolveHandle({ cwd }).pipe(
              Effect.map((handle) => handle.context),
              Effect.orElseSucceed(() => null),
            ),
        });
        const ref = { cwd: repository, repository: "nest", host: "perch.example", number: 41 };
        const listed = () =>
          NodeFS.readFileSync(`${installed}/calls.log`, "utf8")
            .split("\n")
            .filter((line) => line.startsWith('["list-checks"')).length;
        setFakeChangeRequestFields(installed, "feature", {
          checks: [
            { name: "build", status: "success", required: true, url: "https://ci.example/1" },
            { name: "lint", status: "pending", description: null },
          ],
        });
        assert.deepStrictEqual((yield* provider.getChangeRequest(ref)).checks, [
          {
            name: "build",
            status: "success",
            description: null,
            url: "https://ci.example/1",
            required: true,
          },
          { name: "lint", status: "pending", description: null, url: null },
        ]);
        // A status only GitHub has is not the plugin's to print. A list that fails reads as none
        // listed, so the read, and a watch, go on.
        setFakeChangeRequestFields(installed, "feature", {
          checks: [{ name: "deploy", status: "action-required" }],
        });
        assert.deepInclude((yield* provider.getChangeRequest(ref)).checks[0], {
          placeholder: true,
          neverListed: true,
        });
        assert.include(
          (yield* provider.getChangeRequest(ref)).checks[0]?.description,
          "Perch could not list its checks",
        );
        // The account its check names is the viewer, whose own comments a watch passes over.
        assert.strictEqual(yield* provider.getViewer({ cwd: repository }), "wren");
        setFakeChangeRequestFields(installed, "feature", {
          comments: [
            {
              id: "7",
              author: "owl",
              body: "Slow it a little more.",
              createdAt: "2026-08-28T12:00:00.000Z",
              path: "src/landing.ts",
            },
            { id: "8", author: "wren", body: "Done.", createdAt: "2026-08-28T12:05:00.000Z" },
          ],
          conflicting: true,
        });
        assert.deepInclude(yield* provider.getChangeRequestActivity(ref), {
          comments: [
            {
              id: "7",
              kind: "review-comment",
              author: { login: "owl", name: null, avatarUrl: null },
              body: "Slow it a little more.",
              createdAt: "2026-08-28T12:00:00.000Z",
              url: null,
              path: "src/landing.ts",
              reviewState: null,
            },
            {
              id: "8",
              kind: "issue-comment",
              author: { login: "wren", name: null, avatarUrl: null },
              body: "Done.",
              createdAt: "2026-08-28T12:05:00.000Z",
              url: null,
              path: null,
              reviewState: null,
            },
          ],
          commentsTruncated: false,
          reviewThreadsTruncated: true,
        });
        assert.strictEqual((yield* provider.getChangeRequest(ref)).mergeability, "conflicting");
        // An ended one's checks are not asked for.
        const before = listed();
        setFakeChangeRequestState(installed, "feature", "merged");
        assert.strictEqual((yield* provider.getChangeRequest(ref)).state, "merged");
        assert.strictEqual(listed(), before);
      }),
    ),
  );

  it.live("builds links from the manifest, whatever the commands print", () =>
    run(
      Effect.gen(function* () {
        const { changeRequests, installed, repository } = yield* setup();
        NodeFS.writeFileSync(`${repository}/.kite/HEAD`, "feature\n");
        yield* changeRequests.pushAndCreate({ cwd: repository, title: "T", body: "B" });
        const store = `${installed}/changes.json`;
        const changes = JSON.parse(NodeFS.readFileSync(store, "utf8"));
        // Another host and another number in the printed link: the manifest's template stands.
        changes.feature.url = "https://git.example/nest/pull/8";
        NodeFS.writeFileSync(store, JSON.stringify(changes));
        const found = yield* changeRequests.find({
          cwd: repository,
          branch: "feature",
          refresh: true,
        });
        assert.strictEqual(found?.url, "https://perch.example/nest/review/41");
      }),
    ),
  );

  it.live("reads a branch as it is named, and claims no fork's branch", () =>
    run(
      Effect.gen(function* () {
        const { changeRequests, installed, plugins, providers, repository } = yield* setup();
        NodeFS.writeFileSync(`${repository}/.kite/HEAD`, "feature\n");
        yield* changeRequests.pushAndCreate({ cwd: repository, title: "T", body: "B" });
        const store = `${installed}/changes.json`;
        const changes = JSON.parse(NodeFS.readFileSync(store, "utf8"));
        // Another VCS's branch may hold a colon, which Git would read as `owner:branch`.
        changes["topic:fix"] = {
          ...changes.feature,
          number: 42,
          url: "https://perch.example/nest/review/42",
        };
        NodeFS.writeFileSync(store, JSON.stringify(changes));
        assert.deepInclude(yield* changeRequests.find({ cwd: repository, branch: "topic:fix" }), {
          number: 42,
          headRef: "topic:fix",
        });

        // `findByBranch` knows no owner: Git asks the bare name once, and the answer names no
        // owner, so Git does not take it for a fork's branch of that name.
        const { provider } = yield* providers.resolveHandle({ cwd: repository });
        const probe = provider.headBranchProbe?.({
          headSelectors: ["octo:feature", "fork:feature", "feature"],
          state: "open",
        });
        assert.deepStrictEqual(probe, { headSelectors: ["feature"], limit: 2 });
        const [found] = yield* provider.listChangeRequests({
          cwd: repository,
          headSelector: "octo:feature",
          state: "open",
          limit: 2,
        });
        assert.deepInclude(found, { number: 41, headRefName: "feature" });
        assert.isUndefined(found?.headRepositoryOwnerLogin);
        // Nor does it open one from a fork's branch: the command would get the bare name.
        const fromFork = yield* provider
          .createChangeRequest({
            cwd: repository,
            baseRefName: "main",
            headSelector: "octo:other",
            title: "T",
            bodyFile: `${installed}/hint.md`,
          })
          .pipe(Effect.flip);
        assert.include(fromFork.detail, "from a fork's branch");
        assert.isUndefined(fakeChangeRequest(installed, "other"));

        // A refreshed lookup asks the remote the plugin lists now, here after a recheck, not the
        // one of a moment ago.
        NodeFS.writeFileSync(`${repository}/.kite/remote`, "kite://other\n");
        yield* plugins.recheck("kite");
        assert.strictEqual(
          (yield* changeRequests.find({ cwd: repository, branch: "feature", refresh: true }))
            ?.repositoryKey,
          "perch.example/other",
        );
      }),
    ),
  );

  it.live("keeps the change request it created when the host cannot find it yet", () =>
    run(
      Effect.gen(function* () {
        // A host with no `findByBranch` still links what its `createChangeRequest` printed.
        const createOnly = yield* setup({ createOnly: true });
        NodeFS.writeFileSync(`${createOnly.repository}/.kite/HEAD`, "feature\n");
        assert.deepInclude(
          yield* createOnly.changeRequests.pushAndCreate({
            cwd: createOnly.repository,
            title: "T",
            body: "B",
          }),
          { status: "created", number: 41, url: "https://perch.example/nest/review/41" },
        );

        // So does one whose lookup fails right after the create.
        const failing = yield* setup();
        NodeFS.writeFileSync(`${failing.repository}/.kite/HEAD`, "feature\n");
        NodeFS.writeFileSync(`${failing.installed}/find-fails`, "");
        assert.deepInclude(
          yield* failing.changeRequests.pushAndCreate({
            cwd: failing.repository,
            title: "T",
            body: "B",
          }),
          { status: "created", number: 41, url: "https://perch.example/nest/review/41" },
        );
      }),
    ),
  );

  it.live("does not take a branch's earlier change request for the one just created", () =>
    run(
      Effect.gen(function* () {
        const { changeRequests, installed, repository } = yield* setup();
        NodeFS.writeFileSync(`${repository}/.kite/HEAD`, "feature\n");
        // The host answers with another change request after the create, finished or open: the
        // branch had no open one when this one was created, so the create's own answer stands.
        for (const [state, branch, number] of [
          ["closed", "feature", 41],
          ["open", "second", 42],
        ] as const) {
          NodeFS.writeFileSync(`${repository}/.kite/HEAD`, `${branch}\n`);
          NodeFS.writeFileSync(
            `${installed}/lagging.json`,
            JSON.stringify({ number: 7, url: "https://perch.example/nest/review/7", state }),
          );
          assert.deepInclude(
            yield* changeRequests.pushAndCreate({ cwd: repository, title: "New", body: "B" }),
            { status: "created", number, title: "New" },
          );
        }
        // Once the host showed the created one it has caught up: merged, the create is
        // forgotten; open, a later answer naming another one is a new change request.
        for (const shown of ["merged", "open"] as const) {
          const reused = yield* setup();
          NodeFS.writeFileSync(`${reused.repository}/.kite/HEAD`, "feature\n");
          const again = { cwd: reused.repository, title: "T", body: "B" };
          yield* reused.changeRequests.pushAndCreate(again);
          setFakeChangeRequestState(reused.installed, "feature", shown);
          yield* reused.changeRequests.find({ ...again, branch: "feature", refresh: true });
          NodeFS.writeFileSync(
            `${reused.installed}/lagging.json`,
            JSON.stringify({
              number: 42,
              url: "https://perch.example/nest/review/42",
              state: "open",
            }),
          );
          assert.deepInclude(yield* reused.changeRequests.pushAndCreate(again), {
            status: "opened_existing",
            number: 42,
          });
        }
        // And once it named none after showing it, a lookup that fails does not bring it back.
        const gone = yield* setup();
        NodeFS.writeFileSync(`${gone.repository}/.kite/HEAD`, "feature\n");
        const lookup = { cwd: gone.repository, branch: "feature", refresh: true };
        yield* gone.changeRequests.pushAndCreate({ cwd: gone.repository, title: "T", body: "B" });
        assert.strictEqual((yield* gone.changeRequests.find(lookup))?.number, 41);
        NodeFS.writeFileSync(`${gone.installed}/lagging.json`, "null");
        assert.isNull(yield* gone.changeRequests.find(lookup));
        NodeFS.writeFileSync(`${gone.installed}/find-fails`, "");
        assert.isTrue(Exit.isFailure(yield* Effect.exit(gone.changeRequests.find(lookup))));
      }),
    ),
  );

  it.live("refuses a plugin of another kind under an id whose import is still running", () =>
    run(
      Effect.gen(function* () {
        const { home, plugins, temp } = yield* setup();
        const held = writeFakeVcsPlugin(yield* temp("t3-held-source-"), { id: "swift" });
        NodeFS.writeFileSync(`${held}/hold-check`, "");
        const first = yield* plugins.importFolder(held).pipe(Effect.forkScoped);
        // The first import holds the lock inside its check; the second passes its preview meanwhile.
        const staging = yield* stagedCheckStarted(`${home}/plugins`);
        const second = yield* plugins
          .importFolder(writeFakeHostPlugin(yield* temp("t3-clash-source-"), { id: "swift" }))
          .pipe(Effect.flip, Effect.forkScoped);
        NodeFS.writeFileSync(`${staging}/release-check`, "");
        yield* Fiber.join(first);
        assert.include((yield* Fiber.join(second)).detail, 'A VCS plugin with the id "swift"');
        assert.deepStrictEqual(
          (yield* plugins.list).plugins.map((plugin) => plugin.id),
          ["kite", "swift"],
        );
      }),
    ),
  );

  it.live("refuses to open a change request from the base branch", () =>
    run(
      Effect.gen(function* () {
        const { changeRequests, repository } = yield* setup();
        const refused = yield* changeRequests
          .pushAndCreate({ cwd: repository, title: "T", body: "B" })
          .pipe(Effect.flip);
        assert.include(refused.message, "main is the base branch");

        // A host that only finds change requests refuses before the branch is pushed.
        const findOnly = yield* setup({
          extraManifest: {
            commands: { findByBranch: ["./bin/perch.mjs", "find", "{remoteBranch}"] },
          },
        });
        NodeFS.writeFileSync(`${findOnly.repository}/.kite/HEAD`, "feature\n");
        const cannotCreate = yield* findOnly.changeRequests
          .pushAndCreate({ cwd: findOnly.repository, title: "T", body: "B" })
          .pipe(Effect.flip);
        assert.include(cannotCreate.message, "has no createChangeRequest command");
        assert.isFalse(fakeCalls(findOnly.repository).some((call) => call.startsWith("push")));

        // A draft the host's command cannot open is refused before the branch is pushed. A
        // branch whose change request is open already is answered with that one instead.
        const draftless = yield* setup();
        NodeFS.writeFileSync(`${draftless.repository}/.kite/HEAD`, "feature\n");
        const draft = { cwd: draftless.repository, title: "T", body: "B", draft: true };
        const cannotDraft = yield* draftless.changeRequests.pushAndCreate(draft).pipe(Effect.flip);
        assert.include(cannotDraft.message, "The Perch plugin cannot open a draft.");
        assert.isFalse(fakeCalls(draftless.repository).some((call) => call.startsWith("push")));
        const opened = yield* draftless.changeRequests.pushAndCreate({ ...draft, draft: false });
        assert.isDefined(opened.number);
        assert.deepInclude(yield* draftless.changeRequests.pushAndCreate(draft), {
          status: "opened_existing",
          number: opened.number,
        });

        // The host is asked again before the push: a remote the plugin lists anew, here after a
        // recheck, to one no host serves is not answered from the host of a moment ago.
        const moved = yield* setup();
        NodeFS.writeFileSync(`${moved.repository}/.kite/HEAD`, "feature\n");
        assert.isNotNull(yield* moved.changeRequests.host(moved.repository));
        NodeFS.writeFileSync(`${moved.repository}/.kite/remote`, "other://nest\n");
        yield* moved.plugins.recheck("kite");
        const noHost = yield* moved.changeRequests
          .pushAndCreate({ cwd: moved.repository, title: "T", body: "B" })
          .pipe(Effect.flip);
        assert.include(noHost.message, "No host plugin serves this repository");
        assert.isFalse(fakeCalls(moved.repository).some((call) => call.startsWith("push")));

        // A lookup held to a repository refuses the answer of another one.
        const swapped = yield* setup();
        NodeFS.writeFileSync(`${swapped.repository}/.kite/remote`, "kite://other\n");
        yield* swapped.plugins.recheck("kite");
        const elsewhere = yield* swapped.changeRequests
          .find({ cwd: swapped.repository, branch: "feature", repository: "perch\0nest" })
          .pipe(Effect.flip);
        assert.include(elsewhere.message, "remote changed during this action");

        // Nor does another branch checked out while it ran: a command that reads the
        // checkout's branch would open the change request for that one.
        const lateBranch = yield* setup();
        NodeFS.writeFileSync(`${lateBranch.repository}/.kite/HEAD`, "feature\n");
        NodeFS.writeFileSync(`${lateBranch.installed}/head-on-find`, "hotfix\n");
        const branchDuringLookup = yield* lateBranch.changeRequests
          .pushAndCreate({ cwd: lateBranch.repository, title: "T", body: "B" })
          .pipe(Effect.flip);
        assert.include(branchDuringLookup.message, "which is for feature");
        assert.isUndefined(fakeChangeRequest(lateBranch.installed, "feature"));

        // Nor does another branch checked out meanwhile get the pushed one's change request.
        const switched = yield* setup();
        NodeFS.writeFileSync(`${switched.repository}/.kite/HEAD`, "feature\n");
        NodeFS.writeFileSync(`${switched.repository}/.kite/head-after-push`, "hotfix\n");
        const otherBranch = yield* switched.changeRequests
          .pushAndCreate({ cwd: switched.repository, title: "T", body: "B" })
          .pipe(Effect.flip);
        assert.include(otherBranch.message, "hotfix was checked out while feature was pushed");
        assert.isUndefined(fakeChangeRequest(switched.installed, "feature"));

        // A remote that matches without naming the repository the link needs: nothing is
        // created, so a retry cannot open a second change request.
        const optional = yield* setup({
          remoteMatch: "^kite://(?:mapped/(?<repository>[^/]+)|legacy)$",
        });
        NodeFS.writeFileSync(`${optional.repository}/.kite/HEAD`, "feature\n");
        NodeFS.writeFileSync(`${optional.repository}/.kite/remote`, "kite://legacy\n");
        const noRepository = yield* optional.changeRequests
          .pushAndCreate({ cwd: optional.repository, title: "T", body: "B" })
          .pipe(Effect.flip);
        assert.include(noRepository.message, "does not name");
        assert.isUndefined(fakeChangeRequest(optional.installed, "feature"));
      }),
    ),
  );
});

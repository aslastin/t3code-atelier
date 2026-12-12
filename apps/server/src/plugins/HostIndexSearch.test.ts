// oxlint-disable effecttsgo/node-builtin-import -- Fixtures write plugin folders and repositories.
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";

import * as PlatformNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { FileFinder } from "@ff-labs/fff-node";
import * as TestSourceControlHost from "@t3tools/source-control-testing/TestSourceControlHost";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import { vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as SourceControlProviderRegistry from "../sourceControl/SourceControlProviderRegistry.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as VcsProjectConfig from "../vcs/VcsProjectConfig.ts";
import * as WorkspaceEntries from "../workspace/WorkspaceEntries.ts";
import * as WorkspacePaths from "../workspace/WorkspacePaths.ts";
import { HostPluginDrivers } from "./HostPluginDrivers.ts";
import * as HostIndexSearch from "./HostIndexSearch.ts";
import * as PluginService from "./PluginService.ts";
import {
  makeFakeRepository,
  writeFakeHostPlugin,
  writeFakeVcsPlugin,
  type FakeHostPluginOptions,
} from "./testing/fakeVcsPlugin.ts";

// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- Atelier fork test, cleaned up in #200.
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, readdir: vi.fn(actual.readdir), opendir: vi.fn(actual.opendir) };
});

const SESSION_FILES = {
  "src/session/refresh.ts": "export function refreshSession() {\n  return 1;\n}\n",
  "src/session/store.ts": "import { refreshSession } from './refresh';\n",
  "docs/session.md": "# Session\n",
  "README.md": "Kite demo\n",
};

/** A Kite repository on the Perch host, whose index holds the repository's committed files. */
const setup = Effect.fn("test.setup")(function* (
  search: NonNullable<FakeHostPluginOptions["search"]> = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const temp = (prefix: string) =>
    fs.makeTempDirectoryScoped({ prefix }).pipe(Effect.flatMap(fs.realPath));
  const home = yield* temp("t3-host-index-home-");
  const pluginLayer = PluginService.layer.pipe(
    Layer.provide(VcsProcess.layer),
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provide(ServerSettings.ServerSettingsService.layerTest()),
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
    Layer.merge(
      HostIndexSearch.layer,
      WorkspaceEntries.layer.pipe(
        Layer.provide(WorkspacePaths.layer),
        Layer.provide(VcsProcess.layer),
      ),
    ).pipe(Layer.provideMerge(providersLayer)),
  );
  const plugins = Context.get(context, PluginService.PluginService);
  yield* plugins.importFolder(
    writeFakeVcsPlugin(yield* temp("t3-kite-source-"), { remotes: true }),
  );
  yield* plugins.importFolder(writeFakeHostPlugin(yield* temp("t3-perch-source-"), { search }));
  const repository = makeFakeRepository(yield* temp("t3-kite-repo-"), SESSION_FILES);
  NodeFS.writeFileSync(`${repository}/.kite/remote`, "kite://nest\n");
  NodeFS.writeFileSync(`${repository}/.kite/published-revision`, "r41\n");
  const installed = `${home}/plugins/perch`;
  return {
    repository,
    installed,
    plugins,
    hosts: Context.get(context, HostPluginDrivers),
    index: Context.get(context, HostIndexSearch.HostIndexSearch),
    workspaceEntries: Context.get(context, WorkspaceEntries.WorkspaceEntries),
    /** What the index command was given, oldest first. */
    requests: () =>
      NodeFS.existsSync(`${installed}/requests.log`)
        ? NodeFS.readFileSync(`${installed}/requests.log`, "utf8")
            .split("\n")
            .filter((line) => line.length > 0)
            .map((line) => JSON.parse(line) as Record<string, unknown>)
        : [],
  };
});

const layer = Layer.merge(NodeServices.layer, PlatformNodeCrypto.layer);
const run = <A, E>(
  effect: Effect.Effect<A, E, Layer.Success<typeof layer> | Scope.Scope>,
): Effect.Effect<A, E> => effect.pipe(Effect.scoped, Effect.provide(layer));

const entries = (cwd: string, query: string, field = "client:mention") =>
  ({ cwd, target: "entries", query, limit: 20, field }) as const;
const contents = (cwd: string, query: string, options: { wholeWord?: boolean } = {}) =>
  ({ cwd, target: "contents", query, limit: 20, field: "client:text", ...options }) as const;

describe("host index search", () => {
  it.live("asks the host for a project's files and answers with paths in the project", () =>
    run(
      Effect.gen(function* () {
        const { index, installed, repository, requests } = yield* setup();
        const project = `${repository}/src`;
        // The index names a file of another project and one above the repository as well.
        NodeFS.writeFileSync(`${installed}/search-leaks`, "");
        const found = yield* index.search(entries(project, "@session"));
        assert.deepStrictEqual(found, {
          status: "ok",
          provider: "perch",
          source: {
            provider: "perch",
            ref: "main",
            indexRevision: "r41",
            repository: "nest",
            projectPath: "src",
            readsFiles: true,
          },
          entries: [{ path: "session/refresh.ts" }, { path: "session/store.ts" }],
          matches: [],
          truncated: false,
        });
        // The command reads the query from a file, with the project's place in the repository.
        assert.deepStrictEqual(requests(), [
          {
            command: "search-entries",
            repositoryRoot: repository,
            projectPath: "src",
            query: "session",
            limit: 20,
          },
        ]);
      }),
    ),
  );

  it.live("asks no host for a bare @, and reads no folder to answer a search", () =>
    run(
      Effect.gen(function* () {
        const { index, repository, requests } = yield* setup();
        const createFinder = vi.spyOn(FileFinder, "create");
        vi.mocked(NodeFSP.readdir).mockClear();
        vi.mocked(NodeFSP.opendir).mockClear();
        for (const query of ["@", "./", " "])
          assert.strictEqual((yield* index.search(entries(repository, query))).status, "none");
        assert.deepStrictEqual(requests(), []);
        const found = yield* index.search(entries(repository, "refresh"));
        assert.deepStrictEqual(found.entries, [{ path: "src/session/refresh.ts" }]);
        assert.strictEqual(createFinder.mock.calls.length, 0);
        assert.strictEqual(vi.mocked(NodeFSP.readdir).mock.calls.length, 0);
        assert.strictEqual(vi.mocked(NodeFSP.opendir).mock.calls.length, 0);
      }),
    ),
  );

  it.live("finds published lines, and says when the host cannot honor an option", () =>
    run(
      Effect.gen(function* () {
        const { index, repository, requests } = yield* setup();
        // A character outside the BMP before the match: the plugin counts it as one.
        NodeFS.writeFileSync(`${repository}/.kite/base/docs/session.md`, "# 🪁 refreshSession\n");
        // A long line whose preview would end between the two halves of a kite.
        const shown = `refreshSession ${"x".repeat(496)}`;
        NodeFS.writeFileSync(`${repository}/.kite/base/docs/long.md`, `${shown}🪁 tail\n`);
        const found = yield* index.search(contents(repository, "refreshSession"));
        assert.strictEqual(found.status, "ok");
        assert.deepStrictEqual(found.matches, [
          {
            path: "docs/long.md",
            lineNumber: 1,
            lineContent: shown,
            matchRanges: [{ start: 0, end: 14 }],
          },
          {
            path: "docs/session.md",
            lineNumber: 1,
            lineContent: "# 🪁 refreshSession",
            matchRanges: [{ start: 5, end: 19 }],
          },
          {
            path: "src/session/refresh.ts",
            lineNumber: 1,
            lineContent: "export function refreshSession() {",
            matchRanges: [{ start: 16, end: 30 }],
          },
          {
            path: "src/session/store.ts",
            lineNumber: 1,
            lineContent: "import { refreshSession } from './refresh';",
            matchRanges: [{ start: 9, end: 23 }],
          },
        ]);
        assert.deepInclude(requests()[0], {
          command: "search-contents",
          caseSensitive: false,
          wholeWord: false,
          regex: false,
        });
        assert.deepInclude(
          yield* index.search(contents(repository, "refreshSession", { wholeWord: true })),
          { status: "unsupported", provider: "perch", unsupported: ["wholeWord"], matches: [] },
        );
      }),
    ),
  );

  it.live("answers a host that fails as a result, with local search still working", () =>
    run(
      Effect.gen(function* () {
        const { index, installed, plugins, repository, workspaceEntries } = yield* setup();
        NodeFS.writeFileSync(`${repository}/src/session/store.ts`, "// edited\n");
        NodeFS.writeFileSync(`${installed}/search-fails`, "");
        assert.deepStrictEqual(yield* index.search(entries(repository, "session")), {
          status: "failed",
          provider: "perch",
          detail: "perch: the index did not answer",
          entries: [],
          matches: [],
          truncated: false,
        });
        // The local search never asks the host, so it has the changed file whatever the host does.
        const local = yield* workspaceEntries.search({
          cwd: repository,
          query: "session",
          limit: 20,
        });
        assert.deepStrictEqual(
          local.entries.filter((entry) => entry.kind === "file"),
          [{ path: "src/session/store.ts", kind: "file" }],
        );
        // A search that fails on every keystroke is not the plugin's last error in Settings.
        const perch = (yield* plugins.list).hosts?.find((plugin) => plugin.id === "perch");
        assert.isNull(perch?.lastError);
      }),
    ),
  );

  it.live("gives a caller of the local search no path only the host has", () =>
    run(
      Effect.gen(function* () {
        const { repository, requests, workspaceEntries } = yield* setup();
        const local = yield* workspaceEntries.search({
          cwd: repository,
          query: "refresh",
          limit: 20,
        });
        assert.deepStrictEqual(local.entries, []);
        assert.deepStrictEqual(requests(), []);
      }),
    ),
  );

  it.live("reads one published file at a revision, inside the project only", () =>
    run(
      Effect.gen(function* () {
        const { index, repository } = yield* setup();
        const project = `${repository}/src`;
        assert.deepStrictEqual(
          yield* index.readFile({ cwd: project, relativePath: "session/refresh.ts", ref: "r41" }),
          { contents: SESSION_FILES["src/session/refresh.ts"], truncated: false },
        );
        const outside = yield* index
          .readFile({ cwd: project, relativePath: "../README.md", ref: "r41" })
          .pipe(Effect.flip);
        assert.strictEqual(outside.message, "The path must be relative to the project folder.");
        const drive = yield* index
          .readFile({ cwd: repository, relativePath: "C:/work/README.md", ref: "r41" })
          .pipe(Effect.flip);
        assert.strictEqual(drive.message, "The path must be relative to the project folder.");
        // A revision is one argument of the plugin's command, never an option of its tool.
        const option = yield* index
          .readFile({ cwd: project, relativePath: "session/refresh.ts", ref: "--output=x" })
          .pipe(Effect.flip);
        assert.strictEqual(option.message, "The file or the revision cannot be named to the host.");
        // The path is checked as the command gets it, from the repository root.
        NodeFS.mkdirSync(`${repository}/-draft`);
        const dashed = yield* index
          .readFile({ cwd: `${repository}/-draft`, relativePath: "README.md", ref: "r41" })
          .pipe(Effect.flip);
        assert.strictEqual(dashed.message, "The file or the revision cannot be named to the host.");
        const inFolder = yield* index
          .readFile({ cwd: project, relativePath: "-notes.md", ref: "r41" })
          .pipe(Effect.flip);
        assert.notStrictEqual(
          inFolder.message,
          "The file or the revision cannot be named to the host.",
        );
        const gone = yield* index
          .readFile({ cwd: project, relativePath: "session/refresh.ts", ref: "r40" })
          .pipe(Effect.flip);
        assert.strictEqual(gone.message, "perch: no revision r40");
        // A file larger than a preview holds is cut, not refused.
        NodeFS.writeFileSync(`${repository}/.kite/base/src/big.txt`, "line\n".repeat(300_000));
        const big = yield* index.readFile({ cwd: project, relativePath: "big.txt", ref: "main" });
        assert.isTrue(big.truncated);
        assert.isAtMost(big.contents.length, 1024 * 1024);
      }),
    ),
  );

  it.live("takes the limit from the manifest, and reads nothing for a plugin with links only", () =>
    run(
      Effect.gen(function* () {
        const { hosts, index, repository } = yield* setup({
          linksOnly: true,
          requestsPerSecond: 2,
        });
        assert.strictEqual(hosts.entries()[0]?.instance?.index?.intervalMs, 500);
        assert.deepStrictEqual(hosts.entries()[0]?.data.search, ["entries", "contents"]);
        const found = yield* index.search(entries(repository, "refresh"));
        assert.strictEqual(found.source?.readsFiles, false);
        const refused = yield* index
          .readFile({ cwd: repository, relativePath: "README.md", ref: "main" })
          .pipe(Effect.flip);
        assert.strictEqual(
          refused.message,
          "No host plugin reads published files for this folder.",
        );
      }),
    ),
  );
});

// oxlint-disable effecttsgo/node-builtin-import -- Fixtures build Git repositories with the real CLI.
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as PlatformNodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";

import * as ServerConfig from "../config.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as PluginService from "../plugins/PluginService.ts";
import {
  fakeCalls,
  makeFakeRepository,
  writeFakeVcsPlugin,
  type FakeVcsPluginOptions,
} from "../plugins/testing/fakeVcsPlugin.ts";
import { VcsPluginDrivers } from "../plugins/VcsPluginDrivers.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as VcsDriverRegistry from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as KnownWorkspaces from "./KnownWorkspaces.ts";
import * as WorkspaceEntries from "./WorkspaceEntries.ts";
import * as WorkspaceEntryMutations from "./WorkspaceEntryMutations.ts";
import * as WorkspacePaths from "./WorkspacePaths.ts";

const git = (cwd: string, ...args: string[]) =>
  NodeChildProcess.execFileSync(
    "git",
    ["-c", "user.name=Test", "-c", "user.email=test@example.com", ...args],
    { cwd, encoding: "utf8" },
  );

const write = (root: string, file: string, contents = "") => {
  NodeFS.mkdirSync(NodePath.dirname(NodePath.join(root, file)), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(root, file), contents);
};

/** A Git repository whose first commit holds `files`. */
const gitRepository = (root: string, files: Readonly<Record<string, string>>) => {
  git(root, "init", "-q");
  for (const [file, contents] of Object.entries(files)) write(root, file, contents);
  git(root, "add", ".");
  git(root, "commit", "-qm", "initial");
  return root;
};

const status = (cwd: string) => git(cwd, "status", "--porcelain").trimEnd().split("\n");

const tempDir = (prefix: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    return yield* fs.realPath(yield* fs.makeTempDirectoryScoped({ prefix }));
  });

const layerBaseFor = (baseDir: string | { readonly prefix: string }) =>
  Layer.mergeAll(
    WorkspacePaths.layer,
    WorkspaceEntries.layer.pipe(Layer.provide(WorkspacePaths.layer)),
    // oxlint-disable-next-line t3code/no-mock-soup-in-tests -- Atelier fork test, cleaned up in #200.
    Layer.mock(KnownWorkspaces.KnownWorkspaces)({ assertContains: () => Effect.void }),
  ).pipe(
    Layer.provideMerge(ServerConfig.layerTest(process.cwd(), baseDir)),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, PlatformNodeCrypto.layer)),
  );

/** The service with Git, plus a VCS plugin's drivers when given. */
const makeService = (
  plugins?: Context.Context<VcsPluginDrivers>,
  baseDir: string | { readonly prefix: string } = { prefix: "t3-entry-mutations-" },
) =>
  WorkspaceEntryMutations.make.pipe(
    Effect.provide(
      VcsDriverRegistry.layer.pipe(
        Layer.provide(VcsProcess.layer),
        Layer.provide(plugins === undefined ? Layer.empty : Layer.succeedContext(plugins)),
        Layer.provideMerge(layerBaseFor(baseDir)),
      ),
    ),
  );

/** The Kite plugin imported into a fresh T3 home, and a Kite repository holding `sub/b.txt`. */
const kiteSetup = Effect.fn("test.kiteSetup")(function* (options: FakeVcsPluginOptions = {}) {
  const home = yield* tempDir("t3-entry-mutations-home-");
  const source = writeFakeVcsPlugin(yield* tempDir("t3-entry-mutations-plugin-"), options);
  const repository = makeFakeRepository(yield* tempDir("t3-entry-mutations-kite-"), {
    "a.txt": "one\n",
    "sub/b.txt": "two\n",
  });
  const context = yield* Layer.build(
    PluginService.layer.pipe(
      Layer.provide(VcsProcess.layer),
      Layer.provideMerge(SqlitePersistence.layerMemory),
      Layer.provide(ServerSettings.ServerSettingsService.layerTest()),
      Layer.provide(ServerConfig.layerTest(home, home)),
    ),
  );
  yield* Context.get(context, PluginService.PluginService).importFolder(source);
  const service = yield* makeService(
    Context.make(VcsPluginDrivers, Context.get(context, VcsPluginDrivers)),
  );
  return { service, repository };
});

const failure = <A>(
  effect: Effect.Effect<A, WorkspaceEntryMutations.WorkspaceEntryMutationError>,
) =>
  effect.pipe(
    Effect.flip,
    Effect.map((error) => error.failure),
  );

describe("WorkspaceEntryMutations", () => {
  it.live("creates files and folders without replacing an existing entry", () =>
    Effect.gen(function* () {
      const cwd = yield* tempDir("t3-entry-mutations-create-");
      write(cwd, "docs/guide.md", "kept");
      const service = yield* makeService();

      yield* service.create({ cwd, parentPath: "docs", name: "new.md", kind: "file" });
      yield* service.create({ cwd, parentPath: "", name: "notes", kind: "directory" });
      assert.strictEqual(NodeFS.readFileSync(NodePath.join(cwd, "docs/new.md"), "utf8"), "");
      assert.isTrue(NodeFS.statSync(NodePath.join(cwd, "notes")).isDirectory());

      const create = (parentPath: string, name: string) =>
        failure(service.create({ cwd, parentPath, name, kind: "file" }));
      assert.strictEqual(yield* create("docs", "guide.md"), "entry_exists");
      assert.strictEqual(NodeFS.readFileSync(NodePath.join(cwd, "docs/guide.md"), "utf8"), "kept");
      assert.strictEqual(yield* create("missing", "a.md"), "entry_missing");
      assert.strictEqual(yield* create("..", "escape.md"), "outside_root");
      git(cwd, "init", "-q");
      assert.strictEqual(yield* create(".git", "config2"), "outside_root");

      // Nothing longer than read, rename and delete accept is created or renamed into.
      const deep = `${"d".repeat(250)}/${"e".repeat(250)}`;
      NodeFS.mkdirSync(NodePath.join(cwd, deep), { recursive: true });
      assert.strictEqual(yield* create(deep, "long-page.txt"), "invalid_name");
      yield* service.create({ cwd, parentPath: deep, name: "page", kind: "file" });
      assert.strictEqual(
        yield* failure(
          service.rename({ cwd, relativePath: `${deep}/page`, newName: "long-page.txt" }),
        ),
        "invalid_name",
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("renames a partially staged Git file and keeps its staged and unstaged edits", () =>
    Effect.gen(function* () {
      // Long enough for Git to see a rename rather than a delete and an add.
      const base = Array.from({ length: 20 }, (_, line) => `line ${line}\n`).join("");
      const cwd = gitRepository(yield* tempDir("t3-entry-mutations-git-"), { "a.md": base });
      write(cwd, "a.md", `${base}staged\n`);
      git(cwd, "add", "a.md");
      write(cwd, "a.md", `${base}staged\nunstaged\n`);
      const service = yield* makeService();

      const result = yield* service.rename({ cwd, relativePath: "a.md", newName: "b.md" });
      assert.deepStrictEqual(result, { relativePath: "b.md" });
      assert.deepStrictEqual(status(cwd), ["RM a.md -> b.md"]);
      assert.strictEqual(git(cwd, "show", ":b.md"), `${base}staged\n`);
      assert.strictEqual(
        NodeFS.readFileSync(NodePath.join(cwd, "b.md"), "utf8"),
        `${base}staged\nunstaged\n`,
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("moves a folder with tracked and untracked files, which stay untracked", () =>
    Effect.gen(function* () {
      const cwd = gitRepository(yield* tempDir("t3-entry-mutations-git-"), {
        "docs/a.md": "a\n",
        "docs/gone.md": "g\n",
      });
      write(cwd, "docs/untracked.md", "u\n");
      write(cwd, "loose.md", "l\n");
      // Deleted from the panel, not yet staged: `git mv` alone refuses the folder.
      NodeFS.rmSync(NodePath.join(cwd, "docs/gone.md"));
      const service = yield* makeService();

      yield* service.rename({ cwd, relativePath: "docs", newName: "guide" });
      yield* service.rename({ cwd, relativePath: "loose.md", newName: "free.md" });
      assert.deepStrictEqual(status(cwd), [
        " D docs/gone.md",
        "R  docs/a.md -> guide/a.md",
        "?? free.md",
        "?? guide/untracked.md",
      ]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("changes only the case of tracked names and leaves no temporary entry", () =>
    Effect.gen(function* () {
      const cwd = gitRepository(yield* tempDir("t3-entry-mutations-git-"), {
        "Docs/a.md": "a\n",
        "Readme.md": "r\n",
        "Notes/gone.md": "g\n",
      });
      // Its only tracked file is deleted, not yet staged; Git moves nothing out of the folder.
      NodeFS.rmSync(NodePath.join(cwd, "Notes/gone.md"));
      write(cwd, "Notes/untracked.md", "u\n");
      const service = yield* makeService();

      yield* service.rename({ cwd, relativePath: "Docs", newName: "docs" });
      yield* service.rename({ cwd, relativePath: "Readme.md", newName: "README.md" });
      yield* service.rename({ cwd, relativePath: "Notes", newName: "notes" });
      assert.deepStrictEqual(git(cwd, "ls-files").trimEnd().split("\n"), [
        "Notes/gone.md",
        "README.md",
        "docs/a.md",
      ]);
      assert.deepStrictEqual(NodeFS.readdirSync(cwd).sort(), [
        ".git",
        "README.md",
        "docs",
        "notes",
      ]);
      assert.deepStrictEqual(NodeFS.readdirSync(NodePath.join(cwd, "notes")), ["untracked.md"]);
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("refuses to move a folder with merge conflicts", () =>
    Effect.gen(function* () {
      const cwd = gitRepository(yield* tempDir("t3-entry-mutations-git-"), {
        "docs/a.md": "base\n",
      });
      git(cwd, "checkout", "-qb", "other");
      write(cwd, "docs/a.md", "other\n");
      git(cwd, "commit", "-qam", "other");
      git(cwd, "checkout", "-q", "-");
      write(cwd, "docs/a.md", "main\n");
      git(cwd, "commit", "-qam", "main");
      assert.throws(() => git(cwd, "merge", "-q", "other"));
      const service = yield* makeService();

      const error = yield* service
        .rename({ cwd, relativePath: "docs", newName: "guide" })
        .pipe(Effect.flip);
      assert.strictEqual(error.failure, "vcs_failed");
      assert.include(error.detail, "merge conflicts");
      assert.deepStrictEqual(status(cwd), ["UU docs/a.md"]);
      assert.isFalse(NodeFS.existsSync(NodePath.join(cwd, "guide")));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("refuses a name another entry has, even a folder git mv would move into", () =>
    Effect.gen(function* () {
      const cwd = gitRepository(yield* tempDir("t3-entry-mutations-git-"), {
        "a.md": "a\n",
        "target/b.md": "b\n",
      });
      const service = yield* makeService();

      assert.strictEqual(
        yield* failure(service.rename({ cwd, relativePath: "a.md", newName: "target" })),
        "entry_exists",
      );
      assert.deepStrictEqual(status(cwd), [""]);
      assert.deepStrictEqual(NodeFS.readdirSync(NodePath.join(cwd, "target")), ["b.md"]);

      // A hard link by the other spelling is a second entry, not a case-only rename. Only a
      // case-sensitive disk can hold both names.
      const linked = (() => {
        try {
          NodeFS.linkSync(NodePath.join(cwd, "a.md"), NodePath.join(cwd, "A.md"));
          return true;
        } catch {
          return false;
        }
      })();
      if (linked) {
        assert.strictEqual(
          yield* failure(service.rename({ cwd, relativePath: "a.md", newName: "A.md" })),
          "entry_exists",
        );
        NodeFS.rmSync(NodePath.join(cwd, "A.md"));
      }

      // A path deleted on disk but still staged holds content a rename must not replace.
      write(cwd, "staged.md", "staged only\n");
      git(cwd, "add", "staged.md");
      NodeFS.rmSync(NodePath.join(cwd, "staged.md"));
      assert.strictEqual(
        yield* failure(service.rename({ cwd, relativePath: "a.md", newName: "staged.md" })),
        "entry_exists",
      );
      assert.strictEqual(git(cwd, "show", ":staged.md"), "staged only\n");
      // Where the repository ignores case, so does the check.
      // `git config` exits 1 when the key is unset, as on a case-sensitive checkout.
      const ignoreCase = (() => {
        try {
          return git(cwd, "config", "--bool", "core.ignorecase").trim() === "true";
        } catch {
          return false;
        }
      })();
      if (ignoreCase)
        assert.strictEqual(
          yield* failure(service.rename({ cwd, relativePath: "a.md", newName: "STAGED.md" })),
          "entry_exists",
        );
      git(cwd, "reset", "-q", "--", "staged.md");

      // Two renames to one free name at once: the second finds the first's result.
      write(cwd, "one.txt", "1");
      write(cwd, "two.txt", "2");
      const exits = yield* Effect.forEach(
        ["one.txt", "two.txt"],
        (relativePath) => Effect.exit(service.rename({ cwd, relativePath, newName: "result.txt" })),
        { concurrency: "unbounded" },
      );
      assert.lengthOf(
        exits.filter((exit) => exit._tag === "Success"),
        1,
      );
      assert.strictEqual(
        ["one.txt", "two.txt"].filter((file) => NodeFS.existsSync(NodePath.join(cwd, file))).length,
        1,
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("deletes from disk and leaves Git's index for the user to stage", () =>
    Effect.gen(function* () {
      const cwd = gitRepository(yield* tempDir("t3-entry-mutations-git-"), {
        "clean.md": "c\n",
        "staged.md": "s\n",
        "docs/a.md": "a\n",
      });
      write(cwd, "staged.md", "s\nedit\n");
      git(cwd, "add", "staged.md");
      const stagedDiff = git(cwd, "diff", "--cached");
      const service = yield* makeService();

      yield* service.delete({ cwd, relativePath: "clean.md", recursive: false });
      yield* service.delete({ cwd, relativePath: "staged.md", recursive: false });
      assert.deepStrictEqual(status(cwd), [" D clean.md", "MD staged.md"]);
      assert.strictEqual(git(cwd, "diff", "--cached"), stagedDiff);

      assert.strictEqual(
        yield* failure(service.delete({ cwd, relativePath: "docs", recursive: false })),
        "not_empty",
      );
      assert.isTrue(NodeFS.existsSync(NodePath.join(cwd, "docs/a.md")));
      yield* service.delete({ cwd, relativePath: "docs", recursive: true });
      assert.isFalse(NodeFS.existsSync(NodePath.join(cwd, "docs")));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("never deletes or moves a folder holding the server's own state", () =>
    Effect.gen(function* () {
      const cwd = yield* tempDir("t3-entry-mutations-home-");
      const service = yield* makeService(undefined, cwd);
      const { stateDir } = yield* ServerConfig.ServerConfig.pipe(
        Effect.provide(ServerConfig.layerTest(process.cwd(), cwd)),
      );
      NodeFS.mkdirSync(stateDir, { recursive: true });
      const top = NodePath.relative(cwd, stateDir).split(NodePath.sep)[0]!;

      assert.strictEqual(
        yield* failure(service.delete({ cwd, relativePath: top, recursive: true })),
        "outside_root",
      );
      assert.strictEqual(
        yield* failure(service.rename({ cwd, relativePath: top, newName: "moved" })),
        "outside_root",
      );
      // Another spelling is the same folder where case does not matter, and missing elsewhere.
      assert.include(
        ["outside_root", "entry_missing"],
        yield* failure(service.delete({ cwd, relativePath: top.toUpperCase(), recursive: true })),
      );
      assert.isTrue(NodeFS.existsSync(stateDir));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("passes repository-relative paths to the plugin, once per rename", () =>
    Effect.gen(function* () {
      const { service, repository } = yield* kiteSetup();
      const cwd = NodePath.join(repository, "sub");
      write(cwd, "folder/new.txt", "n\n");

      yield* service.rename({ cwd, relativePath: "b.txt", newName: "c.txt" });
      yield* service.rename({ cwd, relativePath: "folder", newName: "moved" });
      assert.deepStrictEqual(
        fakeCalls(repository).filter((call) => call.startsWith("rename-path")),
        ["rename-path sub/b.txt sub/c.txt", "rename-path sub/folder sub/moved"],
      );
      assert.isTrue(NodeFS.existsSync(NodePath.join(cwd, "moved/new.txt")));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("stops after one failed plugin rename", () =>
    Effect.gen(function* () {
      const { service, repository } = yield* kiteSetup();
      write(repository, ".kite/reject-rename");

      const error = yield* service
        .rename({ cwd: repository, relativePath: "a.txt", newName: "b.txt" })
        .pipe(Effect.flip);
      assert.strictEqual(error.failure, "vcs_failed");
      assert.include(error.detail, "Kite cannot rename a.txt");
      assert.lengthOf(
        fakeCalls(repository).filter((call) => call.startsWith("rename-path")),
        1,
      );
      assert.isTrue(NodeFS.existsSync(NodePath.join(repository, "a.txt")));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("lets another workspace act while a plugin rename is still running", () =>
    Effect.gen(function* () {
      const { service, repository } = yield* kiteSetup();
      const started = NodePath.join(repository, ".kite/rename-started");
      const hold = NodePath.join(repository, ".kite/hold-rename");
      NodeChildProcess.execFileSync("mkfifo", [started, hold]);
      write(repository, "sub/a.txt", "one\n");
      const other = yield* tempDir("t3-entry-mutations-other-");
      write(other, "free.txt", "f\n");
      // The same workspace through a link, and one nested in it, wait for the rename.
      const linked = NodePath.join(other, "linked");
      NodeFS.symlinkSync(repository, linked);
      // A sibling nested workspace does not, even once their parent has been used.
      NodeFS.mkdirSync(NodePath.join(repository, "sibling"));
      yield* service.create({ cwd: repository, parentPath: "", name: "used.txt", kind: "file" });

      const held = yield* service
        .rename({ cwd: NodePath.join(repository, "sub"), relativePath: "a.txt", newName: "c.txt" })
        .pipe(Effect.forkChild);
      yield* Effect.promise(() => NodeFSP.readFile(started));
      yield* service.create({
        cwd: NodePath.join(repository, "sibling"),
        parentPath: "",
        name: "free.txt",
        kind: "file",
      });
      const creates = yield* Effect.all(
        [
          failure(service.create({ cwd: linked, parentPath: "sub", name: "c.txt", kind: "file" })),
          failure(
            service.create({
              cwd: NodePath.join(repository, "sub"),
              parentPath: "",
              name: "c.txt",
              kind: "file",
            }),
          ),
        ],
        { concurrency: "unbounded" },
      ).pipe(Effect.forkChild);
      yield* service.rename({ cwd: other, relativePath: "free.txt", newName: "moved.txt" });
      assert.isTrue(NodeFS.existsSync(NodePath.join(other, "moved.txt")));

      yield* Effect.promise(() => NodeFSP.writeFile(hold, "go\n"));
      yield* Fiber.join(held);
      assert.deepStrictEqual(yield* Fiber.join(creates), ["entry_exists", "entry_exists"]);
      assert.strictEqual(
        NodeFS.readFileSync(NodePath.join(repository, "sub/c.txt"), "utf8"),
        "one\n",
      );
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );

  it.live("renames on disk and says so when the plugin has no rename command", () =>
    Effect.gen(function* () {
      const { service, repository } = yield* kiteSetup({ omitCommands: ["renamePath"] });

      const result = yield* service.rename({
        cwd: repository,
        relativePath: "a.txt",
        newName: "renamed.txt",
      });
      assert.deepStrictEqual(result, { relativePath: "renamed.txt", vcsRenameUnrecorded: true });
      assert.isTrue(NodeFS.existsSync(NodePath.join(repository, "renamed.txt")));
    }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});

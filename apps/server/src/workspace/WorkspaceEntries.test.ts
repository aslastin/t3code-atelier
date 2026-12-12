// oxlint-disable effecttsgo/node-builtin-import -- Atelier fork: tests spy on native readdir and make a symlink by hand.
import * as NodeFSP from "node:fs/promises";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { FileFinder } from "@ff-labs/fff-node";
import { it, afterEach, describe, expect } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as TestClock from "effect/testing/TestClock";
import { vi } from "vite-plus/test";

import * as ServerConfig from "../config.ts";
import {
  GitCommandError,
  PROJECT_SEARCH_SCOPE_LOCAL_CHANGES,
  VcsDriverKind,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { VcsPluginDrivers } from "../plugins/VcsPluginDrivers.ts";
import { VcsDriverRegistry } from "../vcs/VcsDriverRegistry.ts";
import * as VcsProcess from "../vcs/VcsProcess.ts";
import * as WorkspaceEntries from "./WorkspaceEntries.ts";
import * as WorkspacePaths from "./WorkspacePaths.ts";

vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, readdir: vi.fn(actual.readdir) };
});

const layerTest = Layer.empty.pipe(
  Layer.provideMerge(WorkspaceEntries.layer.pipe(Layer.provide(WorkspacePaths.layer))),
  Layer.provideMerge(WorkspacePaths.layer),
  Layer.provideMerge(VcsProcess.layer),
  Layer.provide(
    ServerConfig.ServerConfig.layerTest(process.cwd(), {
      prefix: "t3-workspace-entries-test-",
    }),
  ),
  Layer.provideMerge(NodeServices.layer),
);

const makeTempDir = Effect.fn(function* (opts?: { prefix?: string; git?: boolean }) {
  const fileSystem = yield* FileSystem.FileSystem;
  const dir = yield* fileSystem.makeTempDirectoryScoped({
    prefix: opts?.prefix ?? "t3code-workspace-entries-",
  });
  if (opts?.git) {
    yield* git(dir, ["init"]);
  }
  return dir;
});

function writeTextFile(
  cwd: string,
  relativePath: string,
  contents = "",
): Effect.Effect<void, PlatformError.PlatformError, FileSystem.FileSystem | Path.Path> {
  return Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const absolutePath = path.join(cwd, relativePath);
    yield* fileSystem.makeDirectory(path.dirname(absolutePath), { recursive: true });
    yield* fileSystem.writeFileString(absolutePath, contents);
  });
}

const git = (cwd: string, args: ReadonlyArray<string>, env?: NodeJS.ProcessEnv) =>
  Effect.gen(function* () {
    const process = yield* VcsProcess.VcsProcess;
    const result = yield* process.run({
      operation: "WorkspaceEntries.test.git",
      command: "git",
      cwd,
      args,
      ...(env ? { env } : {}),
      timeoutMs: 10_000,
    });
    return result.stdout.trim();
  });

const searchWorkspaceEntries = (input: {
  cwd: string;
  query: string;
  limit: number;
  kind?: "file" | "directory";
}) =>
  Effect.gen(function* () {
    const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
    return yield* workspaceEntries.search(input);
  });

const appendSeparator = (input: string) =>
  Effect.map(HostProcess.Platform, (platform) =>
    input.endsWith("/") || input.endsWith("\\")
      ? input
      : `${input}${platform === "win32" ? "\\" : "/"}`,
  );

it.layer(layerTest, { excludeTestServices: true })("WorkspaceEntries", (it) => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe("list", () => {
    it.effect("lists immediate children including ignored and empty directories", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ git: true });
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const platform = yield* HostProcess.Platform;
        yield* writeTextFile(cwd, "tracked.txt");
        yield* git(cwd, ["add", "tracked.txt"]);
        yield* writeTextFile(cwd, ".gitignore", "node_modules/\n.env\ntracked.txt\n");
        yield* writeTextFile(cwd, ".env", "secret=value");
        if (platform !== "win32") yield* writeTextFile(cwd, ":(draft).md");
        yield* writeTextFile(cwd, "node_modules/pkg/index.js");
        yield* writeTextFile(cwd, "src/index.ts");
        yield* fileSystem.makeDirectory(path.join(cwd, "empty"));
        yield* git(cwd, ["init", "sub"]);
        yield* writeTextFile(cwd, "sub/.gitignore", "dist/\n");
        yield* writeTextFile(cwd, "sub/dist/out.js");
        const gitlink = yield* git(cwd, ["hash-object", "tracked.txt"]);
        yield* git(cwd, ["update-index", "--add", "--cacheinfo", `160000,${gitlink},sub`]);
        // A nested clone that isn't a submodule keeps the outer repository's ignore rules.
        yield* git(cwd, ["init", "node_modules/pkg"]);
        yield* git(cwd, ["init", "sub/dist"]);

        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const root = yield* workspaceEntries.list({ cwd, directoryPath: "" });
        expect(root.entries).toEqual(
          expect.arrayContaining([
            { path: ".env", kind: "file", ignored: true },
            { path: "node_modules", kind: "directory", ignored: true },
            { path: "src", kind: "directory" },
            { path: "empty", kind: "directory" },
            { path: "tracked.txt", kind: "file" },
            ...(platform === "win32" ? [] : [{ path: ":(draft).md", kind: "file" }]),
          ]),
        );
        expect(root.entries.some((entry) => entry.path.includes("/"))).toBe(false);
        expect(root.entries.some((entry) => entry.path === ".git")).toBe(false);
        expect(root.truncated).toBe(false);
        expect(yield* workspaceEntries.list({ cwd, directoryPath: "node_modules/pkg" })).toEqual({
          entries: [{ path: "node_modules/pkg/index.js", kind: "file", ignored: true }],
          truncated: false,
        });
        // Git refuses pathspecs inside a submodule from the outer repository.
        expect((yield* workspaceEntries.list({ cwd, directoryPath: "sub" })).entries).toEqual(
          expect.arrayContaining([
            { path: "sub/.gitignore", kind: "file" },
            { path: "sub/dist", kind: "directory", ignored: true },
          ]),
        );
        expect(yield* workspaceEntries.list({ cwd, directoryPath: "sub/dist" })).toEqual({
          entries: [{ path: "sub/dist/out.js", kind: "file", ignored: true }],
          truncated: false,
        });
        expect(yield* workspaceEntries.list({ cwd, directoryPath: "empty" })).toEqual({
          entries: [],
          truncated: false,
        });
      }),
    );

    it.effect("lists symlinks as what they point to, hiding ones that cannot be opened", () =>
      Effect.gen(function* () {
        const platform = yield* HostProcess.Platform;
        if (platform === "win32") return;
        const cwd = yield* makeTempDir({ git: true });
        const outside = yield* makeTempDir();
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* writeTextFile(cwd, "real.txt");
        yield* writeTextFile(cwd, "realdir/nested.txt");
        yield* writeTextFile(outside, "outside.txt");
        yield* fileSystem.symlink("real.txt", path.join(cwd, "link.txt"));
        yield* fileSystem.symlink("realdir", path.join(cwd, "linkdir"));
        yield* fileSystem.symlink(outside, path.join(cwd, "outside-link"));
        yield* fileSystem.symlink(".git", path.join(cwd, "git-link"));
        yield* fileSystem.symlink("missing", path.join(cwd, "dangling"));

        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const root = yield* workspaceEntries.list({ cwd, directoryPath: "" });
        expect(root.entries.toSorted((a, b) => a.path.localeCompare(b.path))).toEqual([
          { path: "link.txt", kind: "file" },
          { path: "linkdir", kind: "directory" },
          { path: "outside-link", kind: "directory" },
          { path: "real.txt", kind: "file" },
          { path: "realdir", kind: "directory" },
        ]);
        expect(yield* workspaceEntries.list({ cwd, directoryPath: "linkdir" })).toEqual({
          entries: [{ path: "linkdir/nested.txt", kind: "file" }],
          truncated: false,
        });
        expect(yield* workspaceEntries.list({ cwd, directoryPath: "outside-link" })).toEqual({
          entries: [{ path: "outside-link/outside.txt", kind: "file" }],
          truncated: false,
        });
      }),
    );

    it.effect("rejects directory traversal and git internals", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir();
        const outside = yield* makeTempDir();
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* writeTextFile(cwd, ".git/HEAD");
        yield* writeTextFile(outside, "repo/.git/HEAD");
        const platform = yield* HostProcess.Platform;
        if (platform !== "win32") {
          yield* fileSystem.symlink(path.join(outside, "repo/.git"), path.join(cwd, "external"));
        }
        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        for (const directoryPath of [
          "../",
          outside,
          ".git",
          "missing",
          ...(platform !== "win32" ? ["external"] : []),
        ]) {
          const error = yield* workspaceEntries.list({ cwd, directoryPath }).pipe(Effect.flip);
          expect(error._tag).toBe("WorkspaceEntriesReadDirectoryError");
        }
      }),
    );

    it.effect("includes images and other binary files in non-git workspace indexes", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir();
        const imagePaths = ["photo.png", "photo.jpg", "photo.jpeg"];
        const binaryPaths = [...imagePaths, "document.pdf", "archive.zip", "data.bin"];
        for (const filePath of binaryPaths) {
          yield* writeTextFile(cwd, filePath, "\0binary contents\n");
        }
        yield* writeTextFile(cwd, "notes.txt", "plain text\n");

        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const expectedPaths = [...binaryPaths, "notes.txt"].toSorted();
        const listed = yield* workspaceEntries.list({ cwd });
        expect(listed.entries.map((entry) => entry.path).toSorted()).toEqual(expectedPaths);
        expect(listed.truncated).toBe(false);

        const searched = yield* workspaceEntries.search({
          cwd,
          query: "",
          limit: 100,
          kind: "file",
        });
        expect(searched.entries.map((entry) => entry.path).toSorted()).toEqual(expectedPaths);
        expect(searched.truncated).toBe(false);

        const images = yield* workspaceEntries.search({
          cwd,
          query: "",
          limit: 100,
          imageOnly: true,
        });
        expect(images.entries.map((entry) => entry.path).toSorted()).toEqual(imagePaths.toSorted());
        expect(images.truncated).toBe(false);
      }),
    );
  });

  describe("listIgnoredFiles", () => {
    it.effect("lists ignored files with sizes and skips wholly ignored folders", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ git: true });
        yield* writeTextFile(cwd, ".gitignore", "node_modules/\n.env*\n");
        yield* writeTextFile(cwd, ".env", "A=1");
        yield* writeTextFile(cwd, "apps/web/index.ts", "y");
        yield* git(cwd, ["add", "apps/web/index.ts"]);
        yield* writeTextFile(cwd, "apps/web/.env.local", "B=22");
        yield* writeTextFile(cwd, "node_modules/pkg/index.js", "x");

        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        expect(yield* workspaceEntries.listIgnoredFiles({ cwd })).toEqual({
          files: [
            { path: ".env", byteLength: 3 },
            { path: "apps/web/.env.local", byteLength: 4 },
          ],
          truncated: false,
        });
      }),
    );
  });

  describe("search", () => {
    it.effect("applies the file filter before limiting search results", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-file-limit-" });
        yield* writeTextFile(cwd, "src/index.ts");
        yield* writeTextFile(cwd, "src/internal.ts");

        const result = yield* searchWorkspaceEntries({
          cwd,
          query: "src",
          limit: 1,
          kind: "file",
        });

        // Native ranking can put either matching file first.
        expect(result.entries).toHaveLength(1);
        expect(result.entries[0]?.kind).toBe("file");
        expect(["src/index.ts", "src/internal.ts"]).toContain(result.entries[0]?.path);
        expect(result.truncated).toBe(true);
      }),
    );

    it.effect("matches glob metacharacters in the query literally", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-brackets-" });
        yield* writeTextFile(cwd, "src/app/game/[id]/index.tsx");
        yield* writeTextFile(cwd, "src/foo{bar}.ts");
        yield* writeTextFile(cwd, "src/main.ts");
        yield* writeTextFile(cwd, "src/notes.md");

        const search = (query: string) =>
          searchWorkspaceEntries({ cwd, query, limit: 10 }).pipe(
            Effect.map((result) => result.entries.map((entry) => entry.path)),
          );

        for (const query of ["game/[i", "game/[id]"]) {
          expect(yield* search(query)).toContain("src/app/game/[id]/index.tsx");
        }
        expect(yield* search("foo{bar}.ts")).toContain("src/foo{bar}.ts");
        expect((yield* search("*.{ts,tsx}")).toSorted()).toEqual([
          "src/app/game/[id]/index.tsx",
          "src/foo{bar}.ts",
          "src/main.ts",
        ]);
        expect((yield* search("*.{ts}")).toSorted()).toEqual(["src/foo{bar}.ts", "src/main.ts"]);
        expect(yield* search("src/{main}.ts")).toEqual(["src/main.ts"]);
        expect(yield* search("src/{foo{bar},notes}.md")).toEqual(["src/notes.md"]);
      }),
    );

    it.effect("excludes gitignored paths for git repositories", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-gitignore-", git: true });
        yield* writeTextFile(cwd, ".gitignore", ".convex/\nconvex/\nignored.txt\n");
        yield* writeTextFile(cwd, "src/keep.ts", "export {};");
        yield* writeTextFile(cwd, "ignored.txt", "ignore me");
        yield* writeTextFile(cwd, ".convex/local-storage/data.json", "{}");
        yield* writeTextFile(cwd, "convex/UOoS-l/convex_local_storage/modules/data.json", "{}");
        yield* writeTextFile(cwd, ".git/info/exclude", "info-excluded.txt\n");
        yield* writeTextFile(cwd, "info-excluded.txt", "ignore me");
        yield* writeTextFile(cwd, ".git/configured-excludes", "configured-excluded.txt\n");
        yield* git(cwd, ["config", "core.excludesFile", ".git/configured-excludes"]);
        yield* writeTextFile(cwd, "configured-excluded.txt", "ignore me");

        const result = yield* searchWorkspaceEntries({ cwd, query: "", limit: 100 });
        const paths = result.entries.map((entry) => entry.path);

        expect(paths).toContain("src");
        expect(paths).toContain("src/keep.ts");
        expect(paths).not.toContain("ignored.txt");
        expect(paths).not.toContain("info-excluded.txt");
        expect(paths).not.toContain("configured-excluded.txt");
        expect(paths.some((entryPath) => entryPath.startsWith(".convex/"))).toBe(false);
        expect(paths.some((entryPath) => entryPath.startsWith("convex/"))).toBe(false);
      }),
    );

    it.effect("excludes the .git file of a linked worktree or submodule", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-gitfile-" });
        const gitDirs = yield* makeTempDir({ prefix: "t3code-workspace-gitdirs-" });
        yield* git(cwd, ["init", `--separate-git-dir=${gitDirs}/root`]);
        yield* git(cwd, ["init", `--separate-git-dir=${gitDirs}/sub`, "vendor/sub"]);
        yield* writeTextFile(cwd, ".gitmodules", "");
        yield* writeTextFile(cwd, "vendor/sub/lib.ts", "export {};");

        const result = yield* searchWorkspaceEntries({ cwd, query: "git", limit: 100 });
        const paths = result.entries.map((entry) => entry.path);

        expect(paths).toContain(".gitmodules");
        expect(paths).not.toContain(".git");
        expect(paths).not.toContain("vendor/sub/.git");
      }),
    );

    it.effect("indexes symlinked files and directories inside the workspace", () =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-symlinks-" });
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* writeTextFile(cwd, "src/index.ts", "export {};");
        yield* fileSystem.symlink("src", path.join(cwd, "src-link"));
        yield* fileSystem.symlink("src/index.ts", path.join(cwd, "index-link.ts"));
        const symlinkEntries = [
          { kind: "directory", path: "src-link" },
          { kind: "file", path: "index-link.ts" },
        ];

        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const searched = yield* searchWorkspaceEntries({ cwd, query: "link", limit: 100 });
        const listed = yield* workspaceEntries.list({ cwd });

        for (const entry of symlinkEntries) {
          expect(searched.entries).toContainEqual(expect.objectContaining(entry));
          expect(listed.entries).toContainEqual(expect.objectContaining(entry));
        }
      }),
    );

    it.effect("filters symlinked files by glob and exclusion words like fff", () =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-symlink-globs-" });
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* writeTextFile(cwd, "src/index.ts", "export {};");
        yield* fileSystem.symlink("src/index.ts", path.join(cwd, "index-link.ts"));
        yield* fileSystem.symlink("index.ts", path.join(cwd, "src/nested-link.ts"));
        const longLink = `${"a".repeat(200)}.md`;
        yield* fileSystem.symlink("src/index.ts", path.join(cwd, longLink));
        yield* writeTextFile(cwd, "keep.txt", "");
        const search = (query: string) =>
          searchWorkspaceEntries({ cwd, query, limit: 100, kind: "file" }).pipe(
            Effect.map((result) => result.entries.map((entry) => entry.path).toSorted()),
          );

        expect(yield* search("*.ts")).toEqual([
          "index-link.ts",
          "src/index.ts",
          "src/nested-link.ts",
        ]);
        expect(yield* search("**/nested-link.ts")).toEqual(["src/nested-link.ts"]);
        expect(yield* search("*.ts !/src/")).toEqual(["index-link.ts"]);
        expect(yield* search("*.{ts}")).toContain("index-link.ts");
        expect(yield* search("*.ts !src/nested-link.ts")).toEqual([
          "index-link.ts",
          "src/index.ts",
        ]);
        expect(yield* search("*.ts !{i,q}{n,q}{d,q}{e,q}{x,q}{-,q}{l,q}*")).toEqual([
          "src/index.ts",
          "src/nested-link.ts",
        ]);
        expect(yield* search("!*.{ts}")).toEqual([longLink, "keep.txt"].toSorted());
        expect(yield* search("!*.{ts,md}")).toEqual(["keep.txt"]);
        // A backtracking regex would stall the server on this pattern against the long link.
        expect(yield* search(`${"*a".repeat(12)}*b`)).toEqual([]);
        expect(yield* search(`*${"{".repeat(20_000)}a${"}".repeat(20_000)}`)).toEqual([]);
      }),
    );

    it.effect("keeps a short bang word as text for symlinked files like fff", () =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-symlink-bang-" });
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* writeTextFile(cwd, "src/index.ts", "export {};");
        yield* fileSystem.symlink("src/index.ts", path.join(cwd, "wow!!.ts"));

        const result = yield* searchWorkspaceEntries({
          cwd,
          query: "!!",
          limit: 100,
          kind: "file",
        });
        expect(result.entries.map((entry) => entry.path)).toContain("wow!!.ts");
      }),
    );
  });

  describe("searchContents", () => {
    it.effect("returns content matches with file paths, line numbers, and ranges", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-content-search-" });
        yield* writeTextFile(
          cwd,
          "src/shapes.ts",
          "export const square = 4;\nexport const Square = 16;\nexport const squareSize = 8;\n",
        );
        yield* writeTextFile(cwd, "src/other.ts", "const circle = true;\n");

        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const result = yield* workspaceEntries.searchContents({
          cwd,
          query: "Square",
          limit: 100,
          caseSensitive: false,
          wholeWord: true,
          useRegex: false,
        });

        expect(result.matches.map((match) => [match.path, match.lineNumber])).toEqual([
          ["src/shapes.ts", 1],
          ["src/shapes.ts", 2],
        ]);
        expect(result.matches[0]?.matchRanges).toEqual([{ start: 13, end: 19 }]);
        expect(result.truncated).toBe(false);
      }),
    );

    it.effect("honors case sensitivity and gitignore rules", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-content-ignore-", git: true });
        yield* writeTextFile(cwd, ".gitignore", "ignored.txt\n");
        yield* writeTextFile(cwd, "src/keep.ts", "square\nSquare\n");
        yield* writeTextFile(cwd, "ignored.txt", "Square\n");
        yield* writeTextFile(cwd, ".git/info/exclude", "info-excluded.txt\n");
        yield* writeTextFile(cwd, "info-excluded.txt", "Square\n");

        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const result = yield* workspaceEntries.searchContents({
          cwd,
          query: "Square",
          limit: 100,
          caseSensitive: true,
          wholeWord: false,
          useRegex: false,
        });

        expect(result.matches).toHaveLength(1);
        expect(result.matches[0]).toMatchObject({ path: "src/keep.ts", lineNumber: 2 });
      }),
    );

    it.effect("searches an invalid regex literally without matching case", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-content-invalid-regex-" });
        yield* writeTextFile(cwd, "src/calls.ts", "call(Foo(bar));\n");

        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const result = yield* workspaceEntries.searchContents({
          cwd,
          query: "foo(",
          limit: 100,
          caseSensitive: false,
          wholeWord: false,
          useRegex: true,
        });

        expect(result.regexFallbackError).toBeDefined();
        expect(result.matches).toEqual([
          expect.objectContaining({
            path: "src/calls.ts",
            lineNumber: 1,
            matchRanges: [{ start: 5, end: 9 }],
          }),
        ]);
      }),
    );

    it.effect("serves content search once a first scan that outlasted the wait finishes", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-content-slow-scan-" });
        yield* writeTextFile(cwd, "src/notes.ts", "const needle = 1;\n");
        // Real finders; only the initial wait and the progress it reads report a scan still running.
        let scanning = true;
        let finders = 0;
        let settle = (): Promise<unknown> => Promise.resolve();
        const createFinder = FileFinder.create.bind(FileFinder);
        vi.spyOn(FileFinder, "create").mockImplementation((options) => {
          const created = createFinder(options);
          if (!created.ok) return created;
          const finder = created.value;
          finders += 1;
          const waitForIndexReady = finder.waitForIndexReady.bind(finder);
          settle = () => waitForIndexReady(15_000);
          finder.waitForIndexReady = (timeoutMs) =>
            scanning ? Promise.resolve({ ok: true, value: false }) : waitForIndexReady(timeoutMs);
          const getScanProgress = finder.getScanProgressAsync.bind(finder);
          finder.getScanProgressAsync = async () => {
            const progress = await getScanProgress();
            return scanning && progress.ok
              ? {
                  ok: true,
                  value: { ...progress.value, isScanning: true, isWarmupComplete: false },
                }
              : progress;
          };
          return created;
        });
        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const searchNeedle = workspaceEntries
          .searchContents({
            cwd,
            query: "needle",
            limit: 100,
            caseSensitive: true,
            wholeWord: false,
            useRegex: false,
          })
          .pipe(
            Effect.map((result): unknown => result.matches.map((match) => match.path)),
            Effect.catchTags({
              WorkspaceSearchIndexScanTimedOut: (error) => Effect.succeed<unknown>(error._tag),
            }),
          );

        const whileScanning = yield* Effect.all([searchNeedle, searchNeedle], {
          concurrency: "unbounded",
        });
        scanning = false;
        yield* Effect.promise(() => settle());
        const afterScan = yield* searchNeedle;

        expect({ whileScanning, afterScan, finders }).toEqual({
          whileScanning: ["WorkspaceSearchIndexScanTimedOut", "WorkspaceSearchIndexScanTimedOut"],
          afterScan: ["src/notes.ts"],
          finders: 1,
        });
      }),
    );
  });

  describe("browse", () => {
    it.effect("shows dot directories in directory mode and hidden-prefix mode", () =>
      Effect.gen(function* () {
        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-browse-hidden-" });
        yield* writeTextFile(cwd, ".config/settings.json", "{}");
        yield* writeTextFile(cwd, "config/settings.json", "{}");
        const cwdWithSeparator = yield* appendSeparator(cwd);

        const directoryResult = yield* workspaceEntries.browse({
          partialPath: cwdWithSeparator,
        });
        const hiddenPrefixResult = yield* workspaceEntries.browse({
          partialPath: `${cwdWithSeparator}.c`,
        });

        expect(directoryResult.entries.map((entry) => entry.name)).toEqual([".config", "config"]);
        expect(hiddenPrefixResult).toEqual({
          parentPath: cwd,
          entries: [{ name: ".config", fullPath: path.join(cwd, ".config") }],
        });
      }),
    );

    it.effect("lists symlinks to directories under their link path", () =>
      Effect.gen(function* () {
        if ((yield* HostProcess.Platform) === "win32") return;
        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const cwd = yield* makeTempDir({ prefix: "t3code-workspace-browse-symlink-" });
        const externalTarget = yield* makeTempDir({
          prefix: "t3code-workspace-browse-symlink-target-",
        });
        yield* writeTextFile(cwd, "real-dir/readme.md", "hi");
        yield* writeTextFile(cwd, "plain.txt", "hi");

        yield* fileSystem.symlink(externalTarget, path.join(cwd, "personal"));
        yield* fileSystem.symlink(path.join(cwd, "plain.txt"), path.join(cwd, "file-link"));
        yield* fileSystem.symlink(path.join(cwd, "does-not-exist"), path.join(cwd, "broken-link"));

        const result = yield* workspaceEntries.browse({
          partialPath: yield* appendSeparator(cwd),
        });

        expect(result.entries).toEqual([
          { name: "personal", fullPath: path.join(cwd, "personal") },
          { name: "real-dir", fullPath: path.join(cwd, "real-dir") },
        ]);
      }),
    );
  });

  describe("in a VCS plugin's repository", () => {
    it.effect("never walks or indexes the tree, but still lists one folder at a time", () =>
      Effect.gen(function* () {
        const create = vi.spyOn(FileFinder, "create");
        const cwd = yield* makeTempDir();
        // The project sits below the plugin's checkout root, as a project in a subfolder does.
        yield* writeTextFile(cwd, ".kite/HEAD", "main\n");
        yield* writeTextFile(cwd, "app/src/index.ts");
        // A Git repository around the checkout, which ignores it, does not grey its files out.
        yield* git(cwd, ["init"]);
        yield* writeTextFile(cwd, ".gitignore", "app/\n");
        // A Git repository inside keeps its own search.
        const nested = `${cwd}/app/vendor`;
        yield* writeTextFile(nested, "lib/tool.ts");
        yield* git(nested, ["init"]);
        const project = `${cwd}/app`;
        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;

        const inPlugin = Effect.provideService(VcsPluginDrivers, {
          installedMarkers: () => [".kite/HEAD"],
        } as unknown as VcsPluginDrivers["Service"]);
        expect(
          yield* searchWorkspaceEntries({ cwd: project, query: "index", limit: 10 }).pipe(inPlugin),
        ).toEqual({ entries: [], truncated: false, unavailable: true });
        expect(yield* workspaceEntries.list({ cwd: project }).pipe(inPlugin)).toEqual({
          entries: [],
          truncated: false,
        });
        const contents = yield* workspaceEntries
          .searchContents({
            cwd: project,
            query: "x",
            limit: 10,
            caseSensitive: false,
            wholeWord: false,
            useRegex: false,
          })
          .pipe(inPlugin, Effect.flip);
        expect(contents._tag).toBe("WorkspaceEntriesSearchUnavailableError");
        // Opened through a link to the subfolder, it is still the plugin's repository.
        const linked = `${yield* makeTempDir()}/linked`;
        yield* Effect.promise(() => NodeFSP.symlink(project, linked));
        expect(
          yield* searchWorkspaceEntries({ cwd: linked, query: "index", limit: 10 }).pipe(inPlugin),
        ).toEqual({ entries: [], truncated: false, unavailable: true });
        expect(create).not.toHaveBeenCalled();

        const folder = yield* workspaceEntries
          .list({ cwd: project, directoryPath: "src" })
          .pipe(inPlugin);
        expect(folder.entries).toEqual([{ path: "src/index.ts", kind: "file" }]);
        // Clients open its folders one at a time, never all at once.
        expect(folder.treeWalkUnavailable).toBe(true);
        expect(folder.searchScope).toBe(PROJECT_SEARCH_SCOPE_LOCAL_CHANGES);
        // The Git repository around it lists none of its ignored files.
        yield* writeTextFile(project, "app.log");
        yield* writeTextFile(cwd, ".gitignore", "*.log\n");
        yield* git(cwd, ["add", "app/src/index.ts"]);
        expect(yield* workspaceEntries.listIgnoredFiles({ cwd: project }).pipe(inPlugin)).toEqual({
          files: [],
          truncated: false,
        });
        const inside = yield* searchWorkspaceEntries({
          cwd: nested,
          query: "tool",
          limit: 10,
        }).pipe(inPlugin);
        expect(inside.entries.map((entry) => entry.path)).toContain("lib/tool.ts");
      }),
    );

    // A plugin whose `listLocalChanges` answers with `paths`, repository-relative, or fails.
    const withPluginChanges = (
      root: string,
      list: () => Effect.Effect<ReadonlyArray<string>, GitCommandError>,
    ) => {
      let calls = 0;
      const driver = {
        listLocalChanges: () =>
          Effect.suspend(() => {
            calls += 1;
            return list();
          }).pipe(Effect.map((paths) => ({ root, paths, includesCommits: true }))),
      };
      const provide = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(
          Effect.provideService(VcsPluginDrivers, {
            installedMarkers: () => [".kite/HEAD"],
          } as unknown as VcsPluginDrivers["Service"]),
          Effect.provideService(VcsDriverRegistry, {
            detect: () =>
              Effect.succeed({ kind: VcsDriverKind.make("kite"), repository: {}, driver }),
          } as unknown as VcsDriverRegistry["Service"]),
        );
      return { provide, calls: () => calls };
    };

    it.effect("searches only the changed files the plugin lists, inside the project", () =>
      Effect.gen(function* () {
        const create = vi.spyOn(FileFinder, "create");
        const temp = yield* makeTempDir();
        const root = yield* Effect.promise(() => NodeFSP.realpath(temp));
        yield* writeTextFile(root, ".kite/HEAD", "main\n");
        yield* writeTextFile(root, "x/src/changed.ts", "const needle = 1;\n");
        yield* writeTextFile(root, "x/src/untouched.ts", "const needle = 2;\n");
        yield* writeTextFile(root, "xy/other.ts", "const needle = 3;\n");
        const plugin = withPluginChanges(root, () =>
          Effect.succeed(["x/src/changed.ts", "x/gone.ts", "xy/other.ts"]),
        );
        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const x = `${root}/x`;

        // Two clients with a cold cache: one listing serves both.
        const [first, second] = yield* Effect.all(
          [
            searchWorkspaceEntries({ cwd: x, query: "", limit: 10 }),
            searchWorkspaceEntries({ cwd: x, query: "chg", limit: 10 }),
          ],
          { concurrency: "unbounded" },
        ).pipe(plugin.provide);
        expect(plugin.calls()).toBe(1);
        expect(first).toEqual({
          entries: [
            { path: "src/changed.ts", kind: "file" },
            { path: "src", kind: "directory" },
          ],
          truncated: false,
          scope: "localChanges",
        });
        expect(second.entries.map((entry) => entry.path)).toEqual(["src/changed.ts"]);
        // A sibling project's change never shows in this one.
        expect(
          (yield* searchWorkspaceEntries({ cwd: x, query: "other", limit: 10 }).pipe(
            plugin.provide,
          )).entries,
        ).toEqual([]);

        const contents = yield* workspaceEntries
          .searchContents({
            cwd: x,
            query: "needle",
            limit: 10,
            caseSensitive: false,
            wholeWord: true,
            useRegex: false,
          })
          .pipe(plugin.provide);
        expect(contents).toEqual({
          matches: [
            {
              path: "src/changed.ts",
              lineNumber: 1,
              lineContent: "const needle = 1;",
              matchRanges: [{ start: 6, end: 12 }],
            },
          ],
          truncated: false,
          scope: "localChanges",
        });
        // Still the same list, until a known change.
        expect(plugin.calls()).toBe(1);
        yield* workspaceEntries.refresh(root);
        yield* searchWorkspaceEntries({ cwd: x, query: "", limit: 10 }).pipe(plugin.provide);
        expect(plugin.calls()).toBe(2);
        // A change from one project, such as a branch switch, lists its sibling again too.
        const xy = `${root}/xy`;
        yield* searchWorkspaceEntries({ cwd: xy, query: "", limit: 10 }).pipe(plugin.provide);
        yield* workspaceEntries.forgetLocalChanges(x);
        yield* searchWorkspaceEntries({ cwd: xy, query: "", limit: 10 }).pipe(plugin.provide);
        expect(plugin.calls()).toBe(4);
        // Turned off, the plugin's cached list no longer answers.
        const off = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
          effect.pipe(
            Effect.provideService(VcsPluginDrivers, {
              installedMarkers: () => [".kite/HEAD"],
            } as unknown as VcsPluginDrivers["Service"]),
            Effect.provideService(VcsDriverRegistry, {
              detect: () => Effect.succeed(null),
            } as unknown as VcsDriverRegistry["Service"]),
          );
        expect(yield* searchWorkspaceEntries({ cwd: x, query: "", limit: 10 }).pipe(off)).toEqual({
          entries: [],
          truncated: false,
          unavailable: true,
        });
        expect(create).not.toHaveBeenCalled();
      }),
    );

    it.effect("shows a failing plugin command in search, and never walks the tree", () =>
      Effect.gen(function* () {
        const create = vi.spyOn(FileFinder, "create");
        const root = yield* makeTempDir();
        yield* writeTextFile(root, ".kite/HEAD", "main\n");
        yield* writeTextFile(root, "src/index.ts", "needle\n");
        const plugin = withPluginChanges(root, () =>
          Effect.fail(
            new GitCommandError({
              vcs: VcsDriverKind.make("kite"),
              operation: "kite.status",
              command: "status",
              cwd: root,
              detail: "Kite cannot read the checkout",
            }),
          ),
        );
        const readdir = vi.mocked(NodeFSP.readdir);
        readdir.mockClear();
        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const failed = yield* searchWorkspaceEntries({ cwd: root, query: "index", limit: 10 }).pipe(
          plugin.provide,
          Effect.flip,
        );
        expect(failed._tag).toBe("WorkspaceEntriesLocalChangesError");
        expect(failed.message).toContain("Kite cannot read the checkout");
        const contents = yield* workspaceEntries
          .searchContents({
            cwd: root,
            query: "needle",
            limit: 10,
            caseSensitive: false,
            wholeWord: false,
            useRegex: false,
          })
          .pipe(plugin.provide, Effect.flip);
        expect(contents._tag).toBe("WorkspaceEntriesLocalChangesError");
        expect(create).not.toHaveBeenCalled();
        expect(readdir).not.toHaveBeenCalled();
      }),
    );

    it.effect("never walks a folder that holds a plugin's checkout below it", () =>
      Effect.gen(function* () {
        const create = vi.spyOn(FileFinder, "create");
        const wrapper = yield* makeTempDir();
        // A home folder or a wrapper of repositories, with a plugin's checkout two levels down.
        // Hidden folders count too.
        yield* writeTextFile(wrapper, ".work/mono/.kite/HEAD", "main\n");
        yield* writeTextFile(wrapper, ".work/mono/app/index.ts");
        yield* writeTextFile(wrapper, "notes.md");
        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const inPlugin = Effect.provideService(VcsPluginDrivers, {
          installedMarkers: () => [".kite/HEAD"],
        } as unknown as VcsPluginDrivers["Service"]);
        expect(
          yield* searchWorkspaceEntries({ cwd: wrapper, query: "index", limit: 10 }).pipe(inPlugin),
        ).toEqual({ entries: [], truncated: false, unavailable: true });
        expect(create).not.toHaveBeenCalled();
        // Its folders still open one at a time, never all at once.
        const top = yield* workspaceEntries
          .list({ cwd: wrapper, directoryPath: "" })
          .pipe(inPlugin);
        expect(top.entries.map((entry) => entry.path).toSorted()).toEqual([".work", "notes.md"]);
        expect(top.treeWalkUnavailable).toBe(true);
        // A Git folder around a checkout keeps search of its own, not of changed files.
        expect(top.searchScope).toBeUndefined();
      }),
    );

    it.effect(
      "says a tree holding a deeper checkout is never walked, from the folder above it",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTempDir();
          yield* writeTextFile(cwd, "one/two/mono/.kite/HEAD", "main\n");
          const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
          const inPlugin = Effect.provideService(VcsPluginDrivers, {
            installedMarkers: () => [".kite/HEAD"],
          } as unknown as VcsPluginDrivers["Service"]);
          const list = (directoryPath: string) =>
            workspaceEntries.list({ cwd, directoryPath }).pipe(inPlugin);
          expect((yield* list("one")).treeWalkUnavailable).toBeUndefined();
          expect((yield* list("one/two")).treeWalkUnavailable).toBe(true);
          // Found once, it stops search from indexing the project as well.
          const create = vi.spyOn(FileFinder, "create");
          expect(
            yield* searchWorkspaceEntries({ cwd, query: "HEAD", limit: 10 }).pipe(inPlugin),
          ).toEqual({ entries: [], truncated: false, unavailable: true });
          expect(create).not.toHaveBeenCalled();
        }),
    );

    it.effect("remembers a listed checkout while a shallower one already says so", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir();
        yield* writeTextFile(cwd, "first/.kite/HEAD", "main\n");
        yield* writeTextFile(cwd, "a/b/second/.kite/HEAD", "main\n");
        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        const inPlugin = Effect.provideService(VcsPluginDrivers, {
          installedMarkers: () => [".kite/HEAD"],
        } as unknown as VcsPluginDrivers["Service"]);
        yield* workspaceEntries.list({ cwd, directoryPath: "a/b" }).pipe(inPlugin);
        // The shallow checkout goes; the deep one, listed before, still stops the walk.
        yield* Effect.promise(() => NodeFSP.rm(`${cwd}/first`, { recursive: true }));
        yield* TestClock.adjust("2 minutes");
        expect(
          (yield* workspaceEntries.list({ cwd, directoryPath: "" }).pipe(inPlugin))
            .treeWalkUnavailable,
        ).toBe(true);
      }).pipe(Effect.provide(TestClock.layer())),
    );

    it.effect(
      "remembers a listed checkout inside a plugin's repository after that plugin goes",
      () =>
        Effect.gen(function* () {
          const cwd = yield* makeTempDir({ git: true });
          yield* writeTextFile(cwd, ".kite/HEAD", "main\n");
          yield* writeTextFile(cwd, "a/b/child/.other/HEAD", "main\n");
          const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
          const withMarkers = (markers: ReadonlyArray<string>) =>
            Effect.provideService(VcsPluginDrivers, {
              installedMarkers: () => markers,
            } as unknown as VcsPluginDrivers["Service"]);
          yield* workspaceEntries
            .list({ cwd, directoryPath: "a/b" })
            .pipe(withMarkers([".kite/HEAD", ".other/HEAD"]));
          // Kite is removed; the other plugin's checkout found in `a/b` still stops the walk.
          expect(
            (yield* workspaceEntries
              .list({ cwd, directoryPath: "" })
              .pipe(withMarkers([".other/HEAD"]))).treeWalkUnavailable,
          ).toBe(true);
        }),
    );

    it.effect("reads mount points from mount and /proc/self/mounts output", () =>
      Effect.gen(function* () {
        expect(
          WorkspaceEntries.parseMountPoints(
            [
              "/dev/disk3s1s1 on / (apfs, sealed, local, read-only, journaled)",
              "map auto_home on /System/Volumes/Data/home (autofs, automounted, nobrowse)",
              "kite on /Users/me/my mono (macfuse_kite, nodev, nosuid, mounted by me)",
            ].join("\n"),
            "darwin",
          ),
        ).toEqual(["/", "/System/Volumes/Data/home", "/Users/me/my mono"]);
        expect(
          WorkspaceEntries.parseMountPoints(
            "/dev/sda1 / ext4 rw 0 0\nkite /home/me/my\\040mono fuse.kite rw 0 0\n",
            "linux",
          ),
        ).toEqual(["/", "/home/me/my mono"]);
        // A Linux host as it is: kernel and snap mounts, and FUSE checkouts, escaped as the kernel
        // writes them.
        const linux = WorkspaceEntries.parseMountPoints(
          [
            "sysfs /sys sysfs rw,nosuid,nodev,noexec,relatime 0 0",
            "proc /proc proc rw,nosuid,nodev,noexec,relatime 0 0",
            "/dev/nvme0n1p2 / ext4 rw,relatime,errors=remount-ro 0 0",
            "tmpfs /run/user/1000 tmpfs rw,nosuid,nodev,relatime,size=3270364k,mode=700 0 0",
            "/dev/loop3 /snap/core22/1612 squashfs ro,nodev,relatime 0 0",
            "kite /home/me/mono fuse.kite rw,nosuid,nodev,relatime,user_id=1000,group_id=1000 0 0",
            "kite /home/me/work/wt\\011tab\\134x fuse.kite rw,nosuid,nodev,relatime 0 0",
          ].join("\n"),
          "linux",
        );
        expect(linux).toContain("/home/me/work/wt\ttab\\x");
        const path = yield* Path.Path;
        // A mount at any depth below the project counts; the project's own and those above do not.
        expect(WorkspaceEntries.hasMountBelow("/home/me", linux, path, "linux")).toBe(true);
        expect(WorkspaceEntries.hasMountBelow("/home/me/work", linux, path, "linux")).toBe(true);
        expect(WorkspaceEntries.hasMountBelow("/home/me/mono", linux, path, "linux")).toBe(false);
        expect(WorkspaceEntries.hasMountBelow("/home/me/mono/src", linux, path, "linux")).toBe(
          false,
        );
        expect(WorkspaceEntries.hasMountBelow("/home/me/monorepo", linux, path, "linux")).toBe(
          false,
        );
        expect(WorkspaceEntries.hasMountBelow("/srv/project", linux, path, "linux")).toBe(false);
        // On macOS a firmlinked folder has two spellings; either finds a mount under the other.
        const darwin = ["/", "/System/Volumes/Data", "/Users/me/mono"];
        for (const root of ["/Users/me", "/System/Volumes/Data/Users/me"])
          expect(WorkspaceEntries.hasMountBelow(root, darwin, path, "darwin")).toBe(true);
        expect(
          WorkspaceEntries.hasMountBelow(
            "/System/Volumes/Data",
            ["/System/Volumes/Data/Users/a/mount"],
            path,
            "darwin",
          ),
        ).toBe(true);
        expect(
          WorkspaceEntries.hasMountBelow(
            "/System/Volumes",
            ["/System/Volumes/Data"],
            path,
            "darwin",
          ),
        ).toBe(true);
        expect(WorkspaceEntries.hasMountBelow("/Users/me/mono", darwin, path, "darwin")).toBe(
          false,
        );
      }),
    );

    it.effect("probes no folders for a checkout in a Git repository, only the mount table", () =>
      Effect.gen(function* () {
        const cwd = yield* makeTempDir({ git: true });
        yield* writeTextFile(cwd, "vendor/mono/.kite/HEAD", "main\n");
        yield* writeTextFile(cwd, "src/index.ts");
        const inPlugin = Effect.provideService(VcsPluginDrivers, {
          installedMarkers: () => [".kite/HEAD"],
        } as unknown as VcsPluginDrivers["Service"]);
        const result = yield* searchWorkspaceEntries({ cwd, query: "index", limit: 10 }).pipe(
          inPlugin,
        );
        expect(result.unavailable).toBeUndefined();
        expect(result.entries.map((entry) => entry.path)).toContain("src/index.ts");
      }),
    );

    it.effect("drops an index made before a plugin claimed the folder", () =>
      Effect.gen(function* () {
        const create = vi.spyOn(FileFinder, "create");
        const cwd = yield* makeTempDir();
        yield* writeTextFile(cwd, "src/index.ts");
        const workspaceEntries = yield* WorkspaceEntries.WorkspaceEntries;
        yield* searchWorkspaceEntries({ cwd, query: "index", limit: 10 });
        const made = create.mock.calls.length;
        expect(made).toBeGreaterThan(0);
        // A plugin's checkout now: refreshing drops the index instead of walking the tree.
        yield* writeTextFile(cwd, ".kite/HEAD", "main\n");
        yield* workspaceEntries.refresh(cwd).pipe(
          Effect.provideService(VcsPluginDrivers, {
            installedMarkers: () => [".kite/HEAD"],
          } as unknown as VcsPluginDrivers["Service"]),
        );
        yield* searchWorkspaceEntries({ cwd, query: "index", limit: 10 });
        expect(create.mock.calls.length).toBeGreaterThan(made);
      }),
    );
  });
});

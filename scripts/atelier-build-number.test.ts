// oxlint-disable effecttsgo/node-builtin-import -- Drives the real script against a scratch repository.
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import { describe, expect, it } from "vite-plus/test";

const script = NodePath.resolve(import.meta.dirname, "atelier-build-number.sh");

const run = (cwd: string, command: string, args: ReadonlyArray<string>) =>
  NodeChildProcess.spawnSync(command, args, { cwd, encoding: "utf8" });

describe.skipIf(HostProcess.Platform.defaultValue() === "win32")("atelier build number", () => {
  it("counts main's commits that change what ships, and builds only main's", async () => {
    const root = await NodeFSP.mkdtemp(NodePath.join(NodeOS.tmpdir(), "t3-atelier-build-"));
    const repo = NodePath.join(root, "repo");
    const git = (cwd: string, ...args: Array<string>) => {
      const result = run(cwd, "git", ["-c", "user.name=t", "-c", "user.email=t@t", ...args]);
      expect(result.status, result.stderr).toBe(0);
    };
    const commit = async (file: string, message: string) => {
      await NodeFSP.mkdir(NodePath.dirname(NodePath.join(repo, file)), { recursive: true });
      await NodeFSP.writeFile(NodePath.join(repo, file), message);
      git(repo, "add", "-A");
      git(repo, "commit", "-qm", message);
    };
    const buildNumber = (cwd: string, ...args: Array<string>) => run(cwd, "sh", [script, ...args]);
    try {
      await NodeFSP.mkdir(repo);
      git(repo, "init", "-q", "-b", "main");
      await commit("apps/server/a.ts", "feature");
      for (const file of [
        "ATELIER.md",
        "docs/user/a.md",
        ".github/workflows/a.yml",
        ".agents/a.md",
      ]) {
        await commit(file, `only ${file}`);
      }
      expect(buildNumber(repo).stdout.trim()).toBe("1");

      // A pull request merges as one build, however many commits it has.
      git(repo, "switch", "-qc", "topic");
      await commit("packages/shared/a.ts", "one");
      await commit("apps/web/README.md", "two");
      git(repo, "switch", "-q", "main");
      git(repo, "merge", "-q", "--no-ff", "-m", "merge topic", "topic");
      expect(buildNumber(repo).stdout.trim()).toBe("2");

      const shallow = NodePath.join(root, "shallow");
      git(root, "clone", "-q", "--depth", "1", `file://${repo}`, shallow);
      const shallowResult = buildNumber(shallow);
      expect(shallowResult.status).toBe(1);
      expect(shallowResult.stderr).toContain("full history");

      // A DMG builds only main's own commits, never a branch's that could share their N.
      const clone = NodePath.join(root, "clone");
      git(root, "clone", "-q", `file://${repo}`, clone);
      expect(buildNumber(clone, "--from-main").stdout.trim()).toBe("2");
      git(clone, "switch", "-q", "--detach", "origin/topic");
      const branchResult = buildNumber(clone, "--from-main");
      expect(branchResult.status).toBe(1);
      expect(branchResult.stderr).toContain("not a commit of origin/main");
      git(clone, "switch", "-q", "main");
      await NodeFSP.writeFile(NodePath.join(clone, "apps/server/b.ts"), "uncommitted");
      const dirtyResult = buildNumber(clone, "--from-main");
      expect(dirtyResult.status).toBe(1);
      expect(dirtyResult.stderr).toContain("changes that main does not");
    } finally {
      await NodeFSP.rm(root, { recursive: true, force: true });
    }
  });
});

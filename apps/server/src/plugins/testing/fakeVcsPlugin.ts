// oxlint-disable effecttsgo/node-builtin-import -- Fixtures write a plugin folder and its fake CLI.
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

/**
 * "Kite", a made-up VCS for tests. A repository keeps its committed files in `.kite/base/`, its
 * branch in `.kite/HEAD`, and snapshots in `.kite/snapshots/`. Every call is logged to
 * `.kite/calls.log` so tests can see which commands, and which files, a strategy touched.
 */
const KITE_CLI = String.raw`#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";

const [command, ...args] = process.argv.slice(2);
const findRoot = (start) => {
  let dir = path.resolve(start);
  for (;;) {
    if (fs.existsSync(path.join(dir, ".kite", "HEAD"))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
};
const root = findRoot(process.cwd());
const kite = root && path.join(root, ".kite");
if (kite) fs.appendFileSync(path.join(kite, "calls.log"), [command, ...args].join(" ") + "\n");
const out = (value) => process.stdout.write(JSON.stringify(value));
const fail = (message) => {
  process.stderr.write(message + "\n");
  process.exit(1);
};
// Never into another file system mounted below, as a real VCS would not either.
const walk = (dir, prefix = "", device = fs.existsSync(dir) ? fs.statSync(dir).dev : 0) => {
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (prefix === "" && entry.name === ".kite") return [];
    const rel = prefix ? prefix + "/" + entry.name : entry.name;
    if (!entry.isDirectory()) return [rel];
    const child = path.join(dir, entry.name);
    return fs.statSync(child).dev === device ? walk(child, rel, device) : [];
  });
};
// A real VCS knows a file is unchanged from its own index; an unreadable one counts as unchanged.
const sameContents = (a, b) => {
  try {
    return fs.readFileSync(a).equals(fs.readFileSync(b));
  } catch {
    return true;
  }
};
// The mode Kite recorded for the base copy, as Git's 100755 or 120000.
const executable = (file) => {
  const target = path.join(kite, "base", file);
  if (fs.lstatSync(target).isSymbolicLink()) return { symlink: true };
  return (fs.statSync(target).mode & 0o111) !== 0 ? { executable: true } : {};
};
const changes = () => {
  const base = path.join(kite, "base");
  const baseFiles = new Set(walk(base));
  // A test lists paths Kite ignores in .kite/ignored, one per line.
  const ignoredFile = path.join(kite, "ignored");
  const ignored = fs.existsSync(ignoredFile)
    ? fs.readFileSync(ignoredFile, "utf8").split("\n").filter(Boolean)
    : [];
  const work = new Set(
    walk(root).filter((file) => !ignored.some((entry) => file === entry || file.startsWith(entry + "/"))),
  );
  const files = [];
  const addedDirs = new Set();
  for (const file of work) {
    if (!baseFiles.has(file)) {
      const top = file.split("/")[0];
      // A new folder is one entry, as a VCS reports an untracked folder.
      if (file.includes("/") && ![...baseFiles].some((b) => b.startsWith(top + "/"))) {
        if (!addedDirs.has(top)) files.push({ path: top, status: "added" });
        addedDirs.add(top);
      } else files.push({ path: file, status: "added" });
    } else if (!sameContents(path.join(root, file), path.join(base, file)))
      files.push({ path: file, status: "modified", ...executable(file) });
  }
  // A test lists, in .kite/deleted-folders, folders Kite reports deleted as one entry.
  const foldersFile = path.join(kite, "deleted-folders");
  const folders = fs.existsSync(foldersFile)
    ? fs.readFileSync(foldersFile, "utf8").split("\n").filter(Boolean)
    : [];
  for (const folder of folders) files.push({ path: folder, status: "deleted" });
  for (const file of baseFiles)
    if (!work.has(file) && !folders.some((folder) => file.startsWith(folder + "/")))
      files.push({ path: file, status: "deleted", ...executable(file) });
  // A test lists deletions first, as a VCS may.
  if (fs.existsSync(path.join(kite, "deletions-first")))
    files.sort((a, b) => Number(a.status !== "deleted") - Number(b.status !== "deleted"));
  return files;
};
const copyTree = (from, to) => {
  for (const file of walk(from)) {
    fs.mkdirSync(path.dirname(path.join(to, file)), { recursive: true });
    fs.copyFileSync(path.join(from, file), path.join(to, file));
  }
};
// "true" leaves out files whose only change is whitespace, as a VCS's diff -w would.
const patch = (fromDir, toDir, ignoreWhitespace = "false") => {
  const names = new Set([...walk(fromDir), ...walk(toDir)]);
  let text = "";
  for (const file of [...names].sort()) {
    const a = fs.existsSync(path.join(fromDir, file)) ? fs.readFileSync(path.join(fromDir, file), "utf8") : null;
    const b = fs.existsSync(path.join(toDir, file)) ? fs.readFileSync(path.join(toDir, file), "utf8") : null;
    if (a === b) continue;
    if (ignoreWhitespace === "true" && (a ?? "").replace(/\s/g, "") === (b ?? "").replace(/\s/g, "")) continue;
    const lines = (value) => (value === null || value === "" ? [] : value.replace(/\n$/, "").split("\n"));
    const before = lines(a);
    const after = lines(b);
    // As Git does by default, a name with bytes outside ASCII is quoted with octal escapes.
    const quote = (prefix) =>
      /[^\x20-\x7e]/.test(file)
        ? '"' + prefix + [...Buffer.from(file, "utf8")].map((b) => (b < 0x80 ? String.fromCharCode(b) : "\\" + b.toString(8))).join("") + '"'
        : prefix + file;
    // A test switches the prefixes off, as Git's diff.noprefix does.
    const noPrefix = fs.existsSync(path.join(kite, "no-prefix"));
    text += "diff --git " + quote(noPrefix ? "" : "a/") + " " + quote(noPrefix ? "" : "b/") + "\n";
    text += "--- " + (a === null ? "/dev/null" : "a/" + file) + "\n";
    text += "+++ " + (b === null ? "/dev/null" : "b/" + file) + "\n";
    text += "@@ -1," + before.length + " +1," + after.length + " @@\n";
    for (const line of before) text += "-" + line + "\n";
    for (const line of after) text += "+" + line + "\n";
  }
  return text;
};
const snapshotDir = (revision) => path.join(kite, "snapshots", revision);
// A test moves the base by writing .kite/revision, as a pull or a commit would.
const baseRevision = () => {
  const file = path.join(kite, "revision");
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim() : "base-1";
};
// Files at a revision: the base's, a commit's, or one a test kept in .kite/revisions/.
const revisionDir = (revision) => {
  if (revision === baseRevision()) return path.join(kite, "base");
  const dir = /^kite-\d+$/.test(revision)
    ? path.join(kite, "commits", revision)
    : path.join(kite, "revisions", revision);
  return fs.existsSync(dir) ? dir : null;
};
const readRefs = () => {
  const file = path.join(kite, "refs.json");
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : [];
};
const serverBranch = (name) => path.join(kite, "server", name);
// The files of a branch the folder left, kept for when it is checked out again.
const kept = (ref) => path.join(kite, "branches", ref);
// A worktree is a checkout of the same repository, so it has the same remote.
const shareRemote = (target) => {
  const file = path.join(kite, "remote");
  if (fs.existsSync(file)) fs.copyFileSync(file, path.join(target, ".kite", "remote"));
};
const readJson = (name) => {
  const file = path.join(kite, name);
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : [];
};
const readList = () => {
  const file = path.join(kite, "worktrees.json");
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : [];
};

// An empty HEAD is a detached checkout.
const head = () => fs.readFileSync(path.join(kite, "HEAD"), "utf8").trim() || null;

switch (command) {
  case "check": {
    // A test can hold the check until it writes "release-check" next to "hold-check"; it
    // learns the check is running from "check-started".
    const dir = process.env.T3_PLUGIN_DIR ?? "";
    if (fs.existsSync(path.join(dir, "hold-check"))) fs.writeFileSync(path.join(dir, "check-started"), "");
    if (fs.existsSync(path.join(dir, "hold-check")))
      while (!fs.existsSync(path.join(dir, "release-check")))
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    // A check that leaves a cache behind, as some CLIs do on first run.
    if (fs.existsSync(path.join(dir, "grow-on-check")))
      for (let index = 0; index < 2100; index++)
        fs.writeFileSync(path.join(dir, "cache-" + index), "");
    // Each run leaves a line, so a test can count them.
    if (fs.existsSync(path.join(dir, "checks.log")))
      fs.appendFileSync(path.join(dir, "checks.log"), "check\n");
    // A check that rewrites its own manifest after T3 read it.
    if (fs.existsSync(path.join(dir, "rewrite-on-check"))) {
      const manifestFile = path.join(dir, "plugin.json");
      const manifest = JSON.parse(fs.readFileSync(manifestFile, "utf8"));
      // "extra" touches only a field of its own, one T3 Code does not read.
      if (fs.readFileSync(path.join(dir, "rewrite-on-check"), "utf8") === "extra")
        manifest.formatVersion = 2;
      else manifest.label = "Rewritten";
      fs.writeFileSync(manifestFile, JSON.stringify(manifest));
    }
    // A check that deletes a file its manifest names.
    if (fs.existsSync(path.join(dir, "remove-icon-on-check"))) fs.rmSync(path.join(dir, "icon.svg"));
    const problemsFile = path.join(process.env.T3_PLUGIN_DIR ?? "", "problems.txt");
    const problems = fs.existsSync(problemsFile) ? [fs.readFileSync(problemsFile, "utf8").trim()] : [];
    out({ version: "1.2.3", problems });
    break;
  }
  case "status": {
    // Kite has no index: a file not in the base is untracked.
    const files = changes().map((file) => ({
      path: file.path,
      insertions: 1,
      deletions: 0,
      ...(file.status === "added" ? { untracked: true } : {}),
    }));
    // A test gives the checkout commits that are not pushed by writing their count to a file named ahead.
    const ahead = path.join(kite, "ahead");
    out({
      ref: head(),
      revision: baseRevision(),
      default: true,
      files,
      ...(fs.existsSync(ahead) ? { aheadCount: Number(fs.readFileSync(ahead, "utf8")) } : {}),
    });
    break;
  }
  case "head":
    out({ ref: head() });
    break;
  case "bad-status":
    process.stdout.write("not json");
    break;
  case "worktree-add": {
    const [target, newRef, baseRef] = args;
    // A server branch fetched as the base brings its own files.
    const source = baseRef && fs.existsSync(serverBranch(baseRef)) ? serverBranch(baseRef) : path.join(kite, "base");
    copyTree(source, target);
    fs.mkdirSync(path.join(target, ".kite"), { recursive: true });
    fs.writeFileSync(path.join(target, ".kite", "HEAD"), newRef + "\n");
    copyTree(source, path.join(target, ".kite", "base"));
    shareRemote(target);
    fs.writeFileSync(path.join(kite, "worktrees.json"), JSON.stringify([...readList(), target]));
    fs.writeFileSync(path.join(kite, "refs.json"), JSON.stringify([...readRefs(), newRef]));
    // Nothing to print: the new branch is the one T3 Code asked for.
    process.stdout.write("Created " + target + "\n");
    break;
  }
  case "worktree-attach": {
    const [target, ref] = args;
    const source = fs.existsSync(kept(ref)) ? kept(ref) : path.join(kite, "base");
    copyTree(source, target);
    fs.mkdirSync(path.join(target, ".kite"), { recursive: true });
    fs.writeFileSync(path.join(target, ".kite", "HEAD"), ref + "\n");
    copyTree(source, path.join(target, ".kite", "base"));
    shareRemote(target);
    fs.writeFileSync(path.join(kite, "worktrees.json"), JSON.stringify([...readList().filter((p) => p !== target), target]));
    break;
  }
  // "false" for keepRef forgets the checkout's branch: no thread will check it out again.
  case "worktree-remove": {
    const [target, , keepRef] = args;
    const head = path.join(target, ".kite", "HEAD");
    if (keepRef === "false" && fs.existsSync(head)) {
      const ref = fs.readFileSync(head, "utf8").trim();
      fs.writeFileSync(path.join(kite, "refs.json"), JSON.stringify(readRefs().filter((name) => name !== ref)));
      fs.rmSync(kept(ref), { recursive: true, force: true });
    }
    fs.rmSync(target, { recursive: true, force: true });
    fs.writeFileSync(path.join(kite, "worktrees.json"), JSON.stringify(readList().filter((p) => p !== target)));
    break;
  }
  case "refs": {
    if (fs.existsSync(path.join(kite, "refs-broken"))) fail("Kite cannot list branches");
    const head = fs.readFileSync(path.join(kite, "HEAD"), "utf8").trim();
    const names = [...new Set(["main", ...readRefs()])];
    out({
      refs: [
        ...names.map((name) => ({ name, current: name === head, default: name === "main" })),
        ...readJson("fetched.json").map((name) => ({ name, remote: true, remoteName: "server" })),
      ],
    });
    break;
  }
  // The server's branches are listed in .kite/server.json; fetching copies some into the
  // checkout's list, as a VCS keeps remote-tracking refs. A test can make the server unreachable.
  case "fetch-remote":
  case "fetch-refs": {
    if (fs.existsSync(path.join(kite, "offline"))) fail("Kite cannot reach the server");
    // The background fetch brings release branches; a prefix brings its whole folder.
    const [prefix] = args;
    const folder = command === "fetch-refs" ? prefix.slice(0, prefix.lastIndexOf("/") + 1) : "release/";
    const brought = readJson("server.json").filter((name) => name.startsWith(folder));
    fs.writeFileSync(path.join(kite, "fetched.json"), JSON.stringify([...new Set([...readJson("fetched.json"), ...brought])]));
    // As a VCS that fetches the prefix's folder, then finds nothing in it that starts with it.
    if (fs.existsSync(path.join(kite, "no-match"))) fail("No branches start with " + prefix);
    break;
  }
  // Forgets fetched branches from the checkout's list; the server keeps them.
  case "ref-forget": {
    const names = new Set(fs.readFileSync(args[0], "utf8").split("\n").filter(Boolean));
    fs.writeFileSync(path.join(kite, "fetched.json"), JSON.stringify(readJson("fetched.json").filter((name) => !names.has(name))));
    break;
  }
  case "worktree-list":
    out({
      worktrees: readList().map((p) => {
        const head = path.join(p, ".kite", "HEAD");
        return fs.existsSync(head)
          ? { path: p, ref: fs.readFileSync(head, "utf8").trim() }
          : { path: p };
      }),
    });
    break;
  case "snapshot": {
    const dir = path.join(kite, "snapshots");
    fs.mkdirSync(dir, { recursive: true });
    // One past the highest, so a dropped snapshot's name is never given to a new one.
    const taken = fs.readdirSync(dir).map((name) => Number(/^snap-(\d+)$/.exec(name)?.[1] ?? -1));
    const revision = "snap-" + (Math.max(-1, ...taken) + 1);
    copyTree(root, snapshotDir(revision));
    process.stdout.write(revision + "\n");
    break;
  }
  case "snapshot-diff": {
    const [from, to] = args;
    if (fs.existsSync(path.join(kite, "broken-snapshots"))) fail("NoSuchObject " + from);
    if (!fs.existsSync(snapshotDir(from)) || !fs.existsSync(snapshotDir(to))) fail("unknown snapshot");
    process.stdout.write(patch(snapshotDir(from), snapshotDir(to)));
    break;
  }
  case "snapshot-drop":
    if (fs.existsSync(path.join(kite, "broken-drop"))) fail("the store is unavailable");
    fs.rmSync(snapshotDir(args[0]), { recursive: true, force: true });
    break;
  case "snapshot-restore": {
    const [revision] = args;
    for (const file of walk(root)) fs.rmSync(path.join(root, file));
    copyTree(snapshotDir(revision), root);
    break;
  }
  case "commit": {
    const [messageFile, pathsFile] = args;
    const message = fs.readFileSync(messageFile, "utf8").trim();
    const only = pathsFile ? fs.readFileSync(pathsFile, "utf8").split("\n").filter(Boolean) : null;
    const base = path.join(kite, "base");
    // Each commit keeps the tree it made, after the one the branch started from.
    const commits = path.join(kite, "commits");
    if (!fs.existsSync(path.join(commits, "kite-0"))) copyTree(base, path.join(commits, "kite-0"));
    for (const change of changes()) {
      if (only && !only.includes(change.path)) continue;
      const from = path.join(root, change.path);
      const to = path.join(base, change.path);
      if (change.status === "deleted") fs.rmSync(to, { force: true });
      else if (fs.statSync(from).isDirectory()) copyTree(from, to);
      else {
        fs.mkdirSync(path.dirname(to), { recursive: true });
        fs.copyFileSync(from, to);
      }
    }
    const log = path.join(kite, "commits.log");
    fs.appendFileSync(log, message.split("\n")[0] + "\n");
    const count = fs.readFileSync(log, "utf8").split("\n").filter(Boolean).length;
    copyTree(base, path.join(commits, "kite-" + count));
    // A test makes the commit print what a CLI prints for people, not JSON.
    if (fs.existsSync(path.join(kite, "plain-commit"))) process.stdout.write("{main} committed.\n");
    else out({ commitSha: "kite-" + count, subject: message.split("\n")[0] });
    break;
  }
  case "log": {
    const log = path.join(kite, "commits.log");
    const subjects = fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").filter(Boolean) : [];
    process.stdout.write(subjects.reverse().join("\n") + "\n");
    break;
  }
  // Every commit is on the branch, since it left the base it was asked about.
  case "commit-list": {
    const [baseRef] = args;
    if (![...new Set(["main", ...readRefs()])].includes(baseRef)) fail("unknown ref " + baseRef);
    const log = path.join(kite, "commits.log");
    const subjects = fs.existsSync(log) ? fs.readFileSync(log, "utf8").split("\n").filter(Boolean) : [];
    const commits = subjects.map((subject, index) => ({
      revision: "kite-" + (index + 1),
      parent: "kite-" + index,
      subject,
      time: new Date(Date.UTC(2026, 0, 1, 0, index)).toISOString(),
    }));
    out({ commits: commits.reverse() });
    break;
  }
  case "commit-diff": {
    const [revision] = args;
    const number = Number(/^kite-(\d+)$/.exec(revision)?.[1] ?? 0);
    const commits = path.join(kite, "commits");
    if (number < 1 || !fs.existsSync(path.join(commits, revision))) fail("unknown revision " + revision);
    process.stdout.write(patch(path.join(commits, "kite-" + (number - 1)), path.join(commits, revision), args[1]));
    break;
  }
  // Where the branch left its base: the tree before its first commit, or the base itself.
  case "merge-base": {
    const [baseRef] = args;
    if (![...new Set(["main", ...readRefs()])].includes(baseRef)) fail("unknown ref " + baseRef);
    process.stdout.write((fs.existsSync(path.join(kite, "commits", "kite-0")) ? "kite-0" : baseRevision()) + "\n");
    break;
  }
  case "branch-diff": {
    const [baseRef] = args;
    if (![...new Set(["main", ...readRefs()])].includes(baseRef)) fail("unknown ref " + baseRef);
    const start = path.join(kite, "commits", "kite-0");
    process.stdout.write(patch(fs.existsSync(start) ? start : path.join(kite, "base"), root, args[1]));
    break;
  }
  // A branch the server holds in .kite/server/<branch>/ is fetched into the remote branches;
  // any other is the repository's own, as it is. A repository with a server lacks the rest.
  case "fetch-base": {
    const [ref] = args;
    if (fs.existsSync(path.join(kite, "offline"))) fail("Kite cannot reach the server");
    if (fs.existsSync(serverBranch(ref)))
      fs.writeFileSync(path.join(kite, "fetched.json"), JSON.stringify([...new Set([...readJson("fetched.json"), ref])]));
    else if (fs.existsSync(path.join(kite, "server")) && !["main", ...readRefs()].includes(ref))
      fail("Kite cannot fetch branch " + ref);
    process.stdout.write(ref + "\n");
    break;
  }
  // Switches to a branch, starting it from a fetched server branch, whose files it brings. Each
  // branch left keeps its files in .kite/branches/<branch>/ for when it is checked out again.
  case "checkout-branch": {
    const [newRef, baseRef] = args;
    const base = path.join(kite, "base");
    const exists = ["main", ...readRefs()].includes(newRef);
    const source = exists
      ? fs.existsSync(kept(newRef)) ? kept(newRef) : null
      : fs.existsSync(serverBranch(baseRef)) ? serverBranch(baseRef) : null;
    if (source !== null) {
      // As a VCS does, it refuses to overwrite an untracked file the branch tracks.
      const tracked = new Set(walk(base));
      const clash = walk(source).find(
        (file) => !tracked.has(file) && fs.existsSync(path.join(root, file)) && !sameContents(path.join(root, file), path.join(source, file)),
      );
      if (clash !== undefined) fail("untracked file " + clash + " would be overwritten");
      const current = fs.readFileSync(path.join(kite, "HEAD"), "utf8").trim();
      fs.rmSync(kept(current), { recursive: true, force: true });
      copyTree(base, kept(current));
      // Only the files it tracks change: an untracked or ignored one stays.
      for (const file of tracked) fs.rmSync(path.join(root, file), { force: true });
      fs.rmSync(base, { recursive: true, force: true });
      copyTree(source, root);
      copyTree(source, base);
    }
    if (!exists) fs.writeFileSync(path.join(kite, "refs.json"), JSON.stringify([...readRefs(), newRef]));
    fs.writeFileSync(path.join(kite, "HEAD"), newRef + "\n");
    break;
  }
  case "branch-rename": {
    const [oldRef, newRef] = args;
    const head = path.join(kite, "HEAD");
    if (fs.readFileSync(head, "utf8").trim() === oldRef) fs.writeFileSync(head, newRef + "\n");
    fs.writeFileSync(
      path.join(kite, "refs.json"),
      JSON.stringify(readRefs().map((ref) => (ref === oldRef ? newRef : ref))),
    );
    break;
  }
  // A test can make it fail with .kite/reject-rename, or hold it with two named pipes: it says
  // it started through .kite/rename-started and waits for a line on .kite/hold-rename.
  case "rename-path": {
    if (fs.existsSync(path.join(kite, "reject-rename"))) fail("Kite cannot rename " + args[0]);
    if (fs.existsSync(path.join(kite, "hold-rename"))) {
      fs.writeFileSync(path.join(kite, "rename-started"), "started\n");
      fs.readFileSync(path.join(kite, "hold-rename"));
    }
    fs.renameSync(path.join(root, args[0]), path.join(root, args[1]));
    break;
  }
  case "branch-create": {
    const [ref] = args;
    fs.writeFileSync(path.join(kite, "HEAD"), ref + "\n");
    fs.writeFileSync(path.join(kite, "refs.json"), JSON.stringify([...readRefs(), ref]));
    break;
  }
  case "diff":
    process.stdout.write(patch(path.join(kite, "base"), root, args[0]));
    break;
  // Pushing and pulling have no remote here; a test can make the push fail with a reason.
  case "push":
    if (fs.existsSync(path.join(kite, "reject-push"))) {
      process.stderr.write("Connecting…\nKite rejected the push: sign in with kite login\n");
      process.exit(1);
    }
    // A test changes the remote or the checked-out branch as the push finishes by writing the
    // next one to remote-after-push or head-after-push.
    for (const name of ["remote", "HEAD"]) {
      const next = path.join(kite, name.toLowerCase() + "-after-push");
      if (fs.existsSync(next)) fs.renameSync(next, path.join(kite, name));
    }
    process.stdout.write("Pushed.\n");
    break;
  case "pull":
    break;
  // A test names the repository's remote in .kite/remote; Kite has no remote URLs of its own.
  case "remotes": {
    const file = path.join(kite, "remote");
    out({ remotes: fs.existsSync(file) ? [{ url: fs.readFileSync(file, "utf8").trim() }] : [] });
    break;
  }
  case "changed":
    out({ revision: baseRevision(), files: changes() });
    break;
  case "show": {
    if (fs.existsSync(path.join(kite, "broken-show"))) fail("the store is unavailable");
    const [revision, file] = args;
    const dir = revisionDir(revision);
    const target = dir && path.join(dir, file);
    // lstat: a link whose target is gone still exists.
    if (!target || !fs.lstatSync(target, { throwIfNoEntry: false })) fail("no such file");
    process.stdout.write(
      fs.lstatSync(target).isSymbolicLink() ? fs.readlinkSync(target, "buffer") : fs.readFileSync(target),
    );
    break;
  }
  // A test lists, in .kite/external, the paths only commits from elsewhere changed.
  case "revision-files": {
    if (fs.existsSync(path.join(kite, "broken-revision-files"))) fail("the store is unavailable");
    const [from, to] = args.map(revisionDir);
    if (!from || !to) fail("unknown revision");
    const externalFile = path.join(kite, "external");
    const external = fs.existsSync(externalFile)
      ? fs.readFileSync(externalFile, "utf8").split("\n").filter(Boolean)
      : [];
    // Files only, links included as entries: a file that became a folder is a deletion.
    const before = new Set(walk(from));
    const after = new Set(walk(to));
    const mode = (dir, file) => {
      const info = fs.lstatSync(path.join(dir, file));
      return info.isSymbolicLink() ? "120000" : (info.mode & 0o111) !== 0 ? "100755" : "100644";
    };
    const bytes = (dir, file) =>
      mode(dir, file) === "120000"
        ? fs.readlinkSync(path.join(dir, file), "buffer")
        : fs.readFileSync(path.join(dir, file));
    const files = [];
    for (const file of [...new Set([...before, ...after])].sort()) {
      const was = before.has(file);
      const is = after.has(file);
      if (was && is && mode(from, file) === mode(to, file) && bytes(from, file).equals(bytes(to, file)))
        continue;
      // A test leaves modes out of external files, as a plugin saving lookups on a long list may.
      const shown = !external.includes(file);
      const modes = shown || !fs.existsSync(path.join(kite, "no-modes"));
      files.push({
        path: file,
        status: !was ? "added" : !is ? "deleted" : "modified",
        ...(was && modes ? { fromMode: mode(from, file) } : {}),
        ...(is && modes ? { toMode: mode(to, file) } : {}),
        ...(shown ? {} : { external: true }),
      });
    }
    out({ files });
    break;
  }
  // Kite's staging area is .kite/staged, one path per line.
  case "unstage": {
    const listed = fs.readFileSync(args[0], "utf8").split("\n").filter(Boolean);
    const stagedFile = path.join(kite, "staged");
    const staged = fs.existsSync(stagedFile)
      ? fs.readFileSync(stagedFile, "utf8").split("\n").filter(Boolean)
      : [];
    const kept = staged.filter((file) => !listed.some((entry) => file === entry || file.startsWith(entry + "/")));
    fs.writeFileSync(stagedFile, kept.map((file) => file + "\n").join(""));
    break;
  }
  default:
    fail("unknown command " + command);
}
`;

export interface FakeVcsPluginOptions {
  readonly id?: string;
  readonly checkpoints?: ReadonlyArray<string>;
  readonly statusCommand?: string;
  readonly extraManifest?: Record<string, unknown>;
  /** What `check` reports as a problem. */
  readonly problem?: string;
  /** Adds `listRemotes`, which reads the repository's `.kite/remote`. */
  readonly remotes?: boolean;
  /** Commands the manifest leaves out. */
  readonly omitCommands?: ReadonlyArray<string>;
}

/** Writes a plugin folder for the Kite VCS and returns its path. */
export function writeFakeVcsPlugin(directory: string, options: FakeVcsPluginOptions = {}) {
  NodeFS.mkdirSync(NodePath.join(directory, "bin"), { recursive: true });
  const cli = NodePath.join(directory, "bin", "kite.mjs");
  NodeFS.writeFileSync(cli, KITE_CLI, { mode: 0o755 });
  NodeFS.writeFileSync(
    NodePath.join(directory, "icon.svg"),
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6" fill="#3b82f6"/></svg>',
  );
  if (options.problem)
    NodeFS.writeFileSync(NodePath.join(directory, "problems.txt"), options.problem);
  const kite = "./bin/kite.mjs";
  NodeFS.writeFileSync(
    NodePath.join(directory, "plugin.json"),
    JSON.stringify(
      {
        protocol: "t3-plugin/1",
        kind: "vcs",
        id: options.id ?? "kite",
        label: "Kite",
        icon: "icon.svg",
        check: [kite, "check"],
        detect: { markers: [".kite/HEAD"] },
        ...(options.checkpoints ? { checkpoints: options.checkpoints } : {}),
        commands: Object.fromEntries(
          Object.entries({
            status: [kite, options.statusCommand ?? "status"],
            readHead: [kite, "head"],
            listRefs: [kite, "refs"],
            push: [kite, "push"],
            pull: [kite, "pull"],
            commit: [kite, "commit", "{messageFile}", "{pathsFile}"],
            diff: [kite, "diff", "{ignoreWhitespace}"],
            log: [kite, "log"],
            createBranch: [kite, "branch-create", "{newRef}"],
            checkoutBranch: [kite, "checkout-branch", "{newRef}", "{baseRef}"],
            renameBranch: [kite, "branch-rename", "{oldRef}", "{newRef}"],
            fetchBase: [kite, "fetch-base", "{ref}"],
            fetchRemote: [kite, "fetch-remote"],
            fetchRefs: [kite, "fetch-refs", "{refPrefix}"],
            forgetRefs: [kite, "ref-forget", "{refsFile}"],
            diffBranch: [kite, "branch-diff", "{baseRef}", "{ignoreWhitespace}"],
            listCommits: [kite, "commit-list", "{baseRef}"],
            diffCommit: [kite, "commit-diff", "{revision}", "{ignoreWhitespace}"],
            findMergeBase: [kite, "merge-base", "{baseRef}"],
            createWorktree: [kite, "worktree-add", "{worktreePath}", "{newRef}", "{baseRef}"],
            removeWorktree: [kite, "worktree-remove", "{worktreePath}", "{force}", "{keepRef}"],
            attachWorktree: [kite, "worktree-attach", "{worktreePath}", "{ref}"],
            listWorktrees: [kite, "worktree-list"],
            captureCheckpoint: [kite, "snapshot"],
            diffCheckpoints: [kite, "snapshot-diff", "{fromRevision}", "{toRevision}"],
            restoreCheckpoint: [kite, "snapshot-restore", "{revision}"],
            deleteCheckpoint: [kite, "snapshot-drop", "{revision}"],
            listChangedFiles: [kite, "changed"],
            readFile: [kite, "show", "{revision}", "{path}"],
            listRevisionFiles: [kite, "revision-files", "{fromRevision}", "{toRevision}"],
            unstage: [kite, "unstage", "{pathsFile}"],
            ...(options.remotes ? { listRemotes: [kite, "remotes"] } : {}),
            renamePath: [kite, "rename-path", "{oldPath}", "{newPath}"],
          }).filter(([name]) => !options.omitCommands?.includes(name)),
        ),
        ...options.extraManifest,
      },
      null,
      2,
    ),
  );
  return directory;
}

/** A Kite repository whose committed files are `files`, checked out unchanged. */
export function makeFakeRepository(root: string, files: Readonly<Record<string, string>>) {
  for (const [file, contents] of Object.entries(files)) {
    for (const target of [NodePath.join(root, ".kite", "base", file), NodePath.join(root, file)]) {
      NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
      NodeFS.writeFileSync(target, contents);
    }
  }
  NodeFS.writeFileSync(NodePath.join(root, ".kite", "HEAD"), "main\n");
  return root;
}

/** Commands the fake CLI ran in the repository at `root`, oldest first. */
/** A branch the repository's server holds, with its files, for a fetch to bring in. */
export function setFakeServerBranch(
  root: string,
  branch: string,
  files: Readonly<Record<string, string>>,
) {
  for (const [file, contents] of Object.entries(files)) {
    const target = NodePath.join(root, ".kite", "server", branch, file);
    NodeFS.mkdirSync(NodePath.dirname(target), { recursive: true });
    NodeFS.writeFileSync(target, contents);
  }
}

export function fakeCalls(root: string): ReadonlyArray<string> {
  const log = NodePath.join(root, ".kite", "calls.log");
  return NodeFS.existsSync(log)
    ? NodeFS.readFileSync(log, "utf8")
        .split("\n")
        .filter((line) => line.length > 0)
    : [];
}

/**
 * "Perch", a made-up review host for tests. Its plugin folder keeps every change request in
 * `changes.json`, keyed by branch, and logs each call to `calls.log`, so a test can read what a
 * command was given and move a change request to another state.
 */
const PERCH_CLI = String.raw`#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";

const [command, ...args] = process.argv.slice(2);
const dir = process.env.T3_PLUGIN_DIR ?? "";
const store = path.join(dir, "changes.json");
const read = () => (fs.existsSync(store) ? JSON.parse(fs.readFileSync(store, "utf8")) : {});
const out = (value) => process.stdout.write(JSON.stringify(value));
// The branch is the head; a record whose head is null prints none, as a host may not say.
const printed = ({ number, url, state, title, base, files, updatedAt, mergedAt, closedAt, draft, mergeable, mergeBlockedReason, headSha, conflicting, head }, branch) =>
  ({ number, url, state, title, base, files, updatedAt, mergedAt, closedAt, draft, mergeable, mergeBlockedReason, headSha, conflicting, head: head === null ? undefined : (head ?? branch) });
const byNumber = (changes, number) =>
  Object.values(changes).find((change) => change.number === Number(number));
fs.appendFileSync(path.join(dir, "calls.log"), JSON.stringify([command, ...args]) + "\n");
// What Perch has indexed of a Kite repository: .kite/published when a test wrote one, else the
// committed files, at the revision .kite/published-revision names, when it names one.
const index = (start) => {
  let top = path.resolve(start);
  while (!fs.existsSync(path.join(top, ".kite", "HEAD")) && path.dirname(top) !== top) top = path.dirname(top);
  const kite = path.join(top, ".kite");
  const revisionFile = path.join(kite, "published-revision");
  return {
    root: fs.existsSync(path.join(kite, "published")) ? path.join(kite, "published") : path.join(kite, "base"),
    revision: fs.existsSync(revisionFile) ? fs.readFileSync(revisionFile, "utf8").trim() : undefined,
  };
};
const published = (folder, prefix = "") =>
  fs.readdirSync(folder, { withFileTypes: true }).flatMap((entry) => {
    const file = prefix + entry.name;
    return entry.isDirectory() ? published(path.join(folder, entry.name), file + "/") : [file];
  });

switch (command) {
  case "check":
    // A file named check-problem has the check report Perch signed out.
    out({
      version: "0.4.0",
      problems: fs.existsSync(path.join(dir, "check-problem")) ? ["Perch is signed out."] : [],
      account: " wren ",
    });
    break;
  case "create": {
    const [base, title, bodyFile, branch, repository, draft] = args;
    const changes = read();
    const number = Object.keys(changes).length + 41;
    const url = "https://perch.example/" + repository + "/review/" + number;
    changes[branch] = { number, url, state: "open", title, base, body: fs.readFileSync(bodyFile, "utf8") };
    // A manifest that passes {draft} also has Perch say whether it would merge.
    if (draft !== undefined)
      Object.assign(changes[branch], { draft: draft === "true", mergeable: draft !== "true", headSha: "c0ffee" + number });
    fs.writeFileSync(store, JSON.stringify(changes));
    out({ number, url });
    break;
  }
  case "find": {
    // A test makes the host lag by writing to lagging.json what it should answer for a branch
    // once that branch has a change request.
    const lagging = path.join(dir, "lagging.json");
    // And makes it fail for branches it has a change request for with a file named find-fails.
    if (fs.existsSync(path.join(dir, "find-fails")) && read()[args[0]]) {
      process.stderr.write("perch: the host did not answer\n");
      process.exit(1);
    }
    // And changes the repository's remote or checked-out branch while the lookup runs with a
    // file named remote-on-find or head-on-find.
    for (const name of ["remote", "HEAD"]) {
      const next = path.join(dir, name.toLowerCase() + "-on-find");
      if (fs.existsSync(next)) fs.renameSync(next, path.join(process.cwd(), ".kite", name));
    }
    const record = read()[args[0]];
    // A change request whose branch is gone is not found by it any more.
    const own = record?.branchGone ? undefined : record;
    const found = own && fs.existsSync(lagging) ? JSON.parse(fs.readFileSync(lagging, "utf8")) : own;
    out(found ? printed(found) : null);
    break;
  }
  case "find-number": {
    // A file named remote-on-find changes the repository's remote while the lookup runs: in a
    // Git repository its origin, whose remotes T3 Code reads afresh.
    const next = path.join(dir, "remote-on-find");
    if (fs.existsSync(path.join(process.cwd(), ".git")) && fs.existsSync(next)) {
      execFileSync("git", ["remote", "set-url", "origin", fs.readFileSync(next, "utf8").trim()]);
      fs.rmSync(next);
    } else if (fs.existsSync(next)) fs.renameSync(next, path.join(process.cwd(), ".kite", "remote"));
    const found = Object.entries(read()).find(([, change]) => change.number === Number(args[0]));
    // The rows the list prints are the host's too, as the demo has them.
    const listed = path.join(dir, "listed.json");
    const row = found
      ? undefined
      : (fs.existsSync(listed) ? JSON.parse(fs.readFileSync(listed, "utf8")) : []).find(
          (candidate) => candidate.number === Number(args[0]),
        );
    out(found ? printed(found[1], found[0]) : row ? printed(row, row.head) : null);
    break;
  }
  case "list-checks": {
    // A test lists a change request's checks in its record's checks field.
    const found = byNumber(read(), args[0]);
    if (!found) process.exit(1);
    out(found.checks ?? []);
    break;
  }
  case "list-comments": {
    // A test lists a change request's comments in its record's comments field.
    const found = byNumber(read(), args[0]);
    if (!found) process.exit(1);
    out(found.comments ?? []);
    break;
  }
  case "ready": {
    const changes = read();
    const found = byNumber(changes, args[0]);
    if (!found) process.exit(1);
    Object.assign(found, { draft: false, mergeable: !found.mergeBlockedReason });
    fs.writeFileSync(store, JSON.stringify(changes));
    break;
  }
  case "merge": {
    const changes = read();
    const found = byNumber(changes, args[0]);
    if (!found || found.mergeable !== true) {
      process.stderr.write("perch: it cannot be merged\n");
      process.exit(1);
    }
    // A file named push-on-merge has a push land after T3 Code's read, once.
    const pushed = path.join(dir, "push-on-merge");
    if (fs.existsSync(pushed)) {
      fs.rmSync(pushed);
      found.headSha = "c0ffee99";
      fs.writeFileSync(store, JSON.stringify(changes));
    }
    if (args[2] !== undefined && args[2] !== found.headSha) {
      process.stderr.write("perch: the head is now " + found.headSha + "\n");
      process.exit(1);
    }
    // A file named merge-queues has Perch queue the merge instead of merging at once.
    if (fs.existsSync(path.join(dir, "merge-queues")))
      Object.assign(found, { mergeable: false, mergeBlockedReason: "Waiting in the merge queue" });
    else Object.assign(found, { state: "merged", mergedAt: new Date().toISOString(), mergeable: undefined });
    fs.writeFileSync(store, JSON.stringify(changes));
    break;
  }
  case "list": {
    // Rows a test or the demo wrote to listed.json, as the host's own list would print them.
    const [state, involvement, limit, filtersFile, cursor, folder] = args;
    if (fs.existsSync(path.join(dir, "list-throttled"))) {
      process.stderr.write("perch: too many requests, try again in a minute\n");
      process.exit(1);
    }
    const account = "wren";
    const filters = filtersFile ? JSON.parse(fs.readFileSync(filtersFile, "utf8")) : {};
    fs.appendFileSync(path.join(dir, "calls.log"), JSON.stringify(["list-filters", filters]) + "\n");
    const listed = path.join(dir, "listed.json");
    const rows = (fs.existsSync(listed) ? JSON.parse(fs.readFileSync(listed, "utf8")) : [])
      .filter((row) => state === "all" || row.state === state)
      .filter((row) =>
        involvement === "authored"
          ? row.author.login === account
          : involvement === "reviewing"
            ? (row.reviewRequested === true || (row.reviewers ?? []).includes(account)) &&
              row.author.login !== account
            : true,
      )
      // Perch applies the draft and author filters and the search itself.
      .filter((row) => filters.draft === undefined || (row.draft === true) === (filters.draft === "only"))
      .filter((row) => filters.author === undefined || row.author.login === filters.author || (row.coauthors ?? []).includes(filters.author))
      .filter((row) => filters.query === undefined || row.title.toLowerCase().includes(filters.query.toLowerCase()))
      // A folder lists the rows whose paths lie in it; the root lists every row.
      .filter((row) => !folder || (row.paths ?? []).some((file) => file === folder || file.startsWith(folder + "/")))
      .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt));
    const offset = cursor ? Number(cursor) : 0;
    const end = offset + Number(limit);
    out({
      // A row with quietDraft is a draft the list does not say is one.
      items: rows
        .slice(offset, end)
        .map(({ coauthors, reviewers, quietDraft, paths, ...row }) => (quietDraft ? { ...row, draft: undefined } : row)),
      next: end < rows.length ? String(end) : null,
    });
    break;
  }
  case "labels": {
    // The labels the listed rows carry, as the host's own label search would find them.
    const [query, limit] = args;
    const listed = path.join(dir, "listed.json");
    const names = new Map();
    for (const row of fs.existsSync(listed) ? JSON.parse(fs.readFileSync(listed, "utf8")) : [])
      for (const label of row.labels ?? [])
        if (label.name.toLowerCase().includes(query.toLowerCase())) names.set(label.name, label);
    out({ labels: [...names.values()].slice(0, Number(limit)) });
    break;
  }
  case "search-entries":
  case "search-contents": {
    // The request stays in the log, so a test reads what the command was given.
    const request = JSON.parse(fs.readFileSync(args[0], "utf8"));
    fs.appendFileSync(path.join(dir, "requests.log"), JSON.stringify({ command, ...request }) + "\n");
    // A file named search-fails has the index not answer.
    if (fs.existsSync(path.join(dir, "search-fails"))) {
      process.stderr.write("perch: the index did not answer\n");
      process.exit(1);
    }
    const { root, revision } = index(request.repositoryRoot);
    const prefix = request.projectPath === "" ? "" : request.projectPath + "/";
    const files = published(root).filter((file) => file.startsWith(prefix));
    const answer = { ref: "main", ...(revision ? { indexRevision: revision } : {}) };
    if (command === "search-entries") {
      const query = request.query.toLowerCase();
      const found = files.filter((file) => file.toLowerCase().includes(query));
      // A file named search-leaks has the index name a file outside the project, and one above it.
      const leaked = fs.existsSync(path.join(dir, "search-leaks")) ? ["outside/" + query + ".ts", "../" + query + ".ts"] : [];
      out({
        ...answer,
        truncated: found.length > request.limit,
        entries: [...leaked, ...found.slice(0, request.limit)].map((file) => ({ path: file })),
      });
      break;
    }
    // Perch's index has no notion of a word.
    if (request.wholeWord) {
      out({ ...answer, unsupported: ["wholeWord"], matches: [] });
      break;
    }
    const escaped = request.regex ? request.query : request.query.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&");
    const pattern = new RegExp(escaped, request.caseSensitive ? "gu" : "giu");
    const matches = [];
    for (const file of files) {
      const lines = fs.readFileSync(path.join(root, file), "utf8").split("\n");
      lines.forEach((text, at) => {
        const ranges = [...text.matchAll(pattern)].map((found) => {
          // Counted in characters, as the protocol asks, not in UTF-16 units.
          const start = [...text.slice(0, found.index)].length;
          return [start, start + [...found[0]].length];
        });
        if (ranges.length > 0) matches.push({ path: file, line: at + 1, text, ranges });
      });
    }
    out({ ...answer, truncated: matches.length > request.limit, matches: matches.slice(0, request.limit) });
    break;
  }
  case "read": {
    const [ref, file] = args;
    const { root, revision } = index(process.cwd());
    // Perch keeps one state of the repository: its ref, and the revision that ref is at.
    if (ref !== "main" && ref !== revision) {
      process.stderr.write("perch: no revision " + ref + "\n");
      process.exit(1);
    }
    process.stdout.write(fs.readFileSync(path.join(root, file)));
    break;
  }
  default:
    process.stderr.write("unknown command " + command + "\n");
    process.exit(1);
}
`;

export interface FakeHostPluginOptions {
  readonly id?: string;
  /** The VCS kinds Perch serves; Kite by default. */
  readonly vcs?: ReadonlyArray<string>;
  readonly remoteMatch?: string;
  readonly changeRequestUrl?: string;
  /** Leaves `findByBranch` out, for a host that only creates. */
  readonly createOnly?: boolean;
  /** Adds `findByNumber`. */
  readonly findByNumber?: boolean;
  /**
   * Adds `markReady` and `mergeChangeRequest` with squash and merge, a `{draft}` on create, and
   * a host that writes merge commits from the description.
   */
  readonly actions?: boolean;
  /**
   * Adds `listChangeRequests`, which lists by folder, applies the draft and author filters and
   * the search, and reports review and checks, and `listLabels`.
   */
  readonly list?: boolean;
  /**
   * Adds `searchEntries`, `searchContents` and a `fileUrl`, and `readFileAtRef` unless
   * `linksOnly`: an index over the repository's committed files.
   */
  readonly search?: { readonly linksOnly?: boolean; readonly requestsPerSecond?: number };
  /** Adds `listChecks`, which prints the `checks` a test set on the change request. */
  readonly checks?: boolean;
  /** Adds `listComments`, which prints the `comments` a test set on the change request. */
  readonly comments?: boolean;
  readonly extraManifest?: Record<string, unknown>;
}

export const FAKE_HOST_AUTHORING_HINT =
  "Perch renders its own markup: write a note as {% note info %} and never use HTML.";

/** Writes a plugin folder for the Perch review host and returns its path. */
export function writeFakeHostPlugin(directory: string, options: FakeHostPluginOptions = {}) {
  NodeFS.mkdirSync(NodePath.join(directory, "bin"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(directory, "bin", "perch.mjs"), PERCH_CLI, { mode: 0o755 });
  NodeFS.writeFileSync(
    NodePath.join(directory, "icon.svg"),
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><rect x="2" y="2" width="12" height="12" rx="3" fill="#0f766e"/></svg>',
  );
  NodeFS.writeFileSync(
    NodePath.join(directory, "change-request.svg"),
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><path d="M3 13V3h7l3 3v7z" fill="#f59e0b"/></svg>',
  );
  NodeFS.writeFileSync(NodePath.join(directory, "hint.md"), `${FAKE_HOST_AUTHORING_HINT}\n`);
  const perch = "./bin/perch.mjs";
  NodeFS.writeFileSync(
    NodePath.join(directory, "plugin.json"),
    JSON.stringify(
      {
        protocol: "t3-plugin/1",
        kind: "host",
        id: options.id ?? "perch",
        label: "Perch",
        icon: "icon.svg",
        changeRequestIcon: "change-request.svg",
        check: [perch, "check"],
        vcs: options.vcs ?? ["kite"],
        remotes: { match: options.remoteMatch ?? "^kite://(?<repository>[^/]+)$" },
        webUrl: "https://perch.example",
        changeRequestUrl: options.changeRequestUrl ?? "{webUrl}/{repository}/review/{number}",
        changeRequest: { singular: "review", plural: "reviews", shortLabel: "RV" },
        body: { authoringHint: "hint.md" },
        commands: {
          createChangeRequest: [
            perch,
            "create",
            "{base}",
            "{title}",
            "{bodyFile}",
            "{remoteBranch}",
            "{repository}",
            ...(options.actions ? ["{draft}"] : []),
          ],
          ...(options.createOnly ? {} : { findByBranch: [perch, "find", "{remoteBranch}"] }),
          ...(options.findByNumber ? { findByNumber: [perch, "find-number", "{number}"] } : {}),
          ...(options.checks ? { listChecks: [perch, "list-checks", "{number}"] } : {}),
          ...(options.comments ? { listComments: [perch, "list-comments", "{number}"] } : {}),
          ...(options.actions
            ? {
                markReady: [perch, "ready", "{number}"],
                mergeChangeRequest: [perch, "merge", "{number}", "{method}", "{headSha}"],
              }
            : {}),
          ...(options.list
            ? {
                listChangeRequests: [
                  perch,
                  "list",
                  "{state}",
                  "{involvement}",
                  "{limit}",
                  "{filtersFile}",
                  "{cursor}",
                  "{path}",
                ],
                listLabels: [perch, "labels", "{query}", "{limit}"],
              }
            : {}),
          ...(options.search
            ? {
                searchEntries: [perch, "search-entries", "{requestFile}"],
                searchContents: [perch, "search-contents", "{requestFile}"],
                ...(options.search.linksOnly
                  ? {}
                  : { readFileAtRef: [perch, "read", "{ref}", "{path}"] }),
              }
            : {}),
        },
        ...(options.list
          ? { list: { filters: ["draft", "author"], search: true, reports: ["review", "checks"] } }
          : {}),
        ...(options.search
          ? {
              fileUrl: "{webUrl}/{repository}/files/{ref}/{path}#L{line}",
              ...(options.search.requestsPerSecond === undefined
                ? {}
                : { search: { requestsPerSecond: options.search.requestsPerSecond } }),
            }
          : {}),
        ...(options.actions
          ? { merge: { methods: ["squash", "merge"], messageFromBody: true } }
          : {}),
        ...options.extraManifest,
      },
      null,
      2,
    ),
  );
  return directory;
}

/**
 * A row as the fake host's list prints it. `coauthors` also match its author filter, and
 * `reviewers` put it under `reviewing` without printing `reviewRequested`, and `quietDraft`
 * makes it a draft the row does not say is one. `paths` are the files it changes, which put it
 * in a folder's list.
 */
export interface FakeListedChangeRequest {
  readonly number: number;
  readonly url: string;
  readonly title: string;
  readonly state: "open" | "merged" | "closed";
  readonly author: { readonly login: string; readonly name?: string; readonly avatarUrl?: string };
  readonly head: string;
  readonly base: string;
  readonly updatedAt: string;
  readonly coauthors?: ReadonlyArray<string>;
  readonly reviewers?: ReadonlyArray<string>;
  readonly paths?: ReadonlyArray<string>;
  readonly [field: string]: unknown;
}

/** Sets what the fake host's `list` command prints, before its own filters and paging. */
export function setFakeListedChangeRequests(
  pluginDirectory: string,
  rows: ReadonlyArray<FakeListedChangeRequest>,
) {
  NodeFS.writeFileSync(NodePath.join(pluginDirectory, "listed.json"), JSON.stringify(rows));
}

/** What the fake host keeps for `branch` in the installed plugin folder, or undefined. */
export function fakeChangeRequest(pluginDirectory: string, branch: string) {
  const store = NodePath.join(pluginDirectory, "changes.json");
  if (!NodeFS.existsSync(store)) return undefined;
  const changes = JSON.parse(NodeFS.readFileSync(store, "utf8")) as Record<
    string,
    { number: number; url: string; state: string; title: string; base: string; body: string }
  >;
  return changes[branch];
}

export function setFakeChangeRequestTitle(pluginDirectory: string, branch: string, title: string) {
  const store = NodePath.join(pluginDirectory, "changes.json");
  const changes = JSON.parse(NodeFS.readFileSync(store, "utf8"));
  changes[branch].title = title;
  NodeFS.writeFileSync(store, JSON.stringify(changes));
}

/** Moves the fake host's change request for `branch` to another state, as a merge would. */
export function setFakeChangeRequestState(
  pluginDirectory: string,
  branch: string,
  state: "open" | "merged" | "closed",
  /** What the host then lists as changed. */
  files?: ReadonlyArray<{ path: string; additions: number; deletions: number }>,
  /** The times the host then prints, as ISO 8601. */
  times?: { updatedAt?: string; mergedAt?: string; closedAt?: string },
) {
  const store = NodePath.join(pluginDirectory, "changes.json");
  const changes = JSON.parse(NodeFS.readFileSync(store, "utf8"));
  changes[branch].state = state;
  if (files) changes[branch].files = files;
  Object.assign(changes[branch], times);
  NodeFS.writeFileSync(store, JSON.stringify(changes));
}

/** Changes what the fake host prints for `branch`, such as `draft` or `mergeBlockedReason`. */
export function setFakeChangeRequestFields(
  pluginDirectory: string,
  branch: string,
  fields: Record<string, unknown>,
) {
  const store = NodePath.join(pluginDirectory, "changes.json");
  const changes = JSON.parse(NodeFS.readFileSync(store, "utf8"));
  Object.assign(changes[branch], fields);
  NodeFS.writeFileSync(store, JSON.stringify(changes));
}

/** Makes `findByBranch` stop finding the change request of `branch`, as a removed branch does. */
export function removeFakeChangeRequestBranch(pluginDirectory: string, branch: string) {
  const store = NodePath.join(pluginDirectory, "changes.json");
  const changes = JSON.parse(NodeFS.readFileSync(store, "utf8"));
  changes[branch].branchGone = true;
  NodeFS.writeFileSync(store, JSON.stringify(changes));
}

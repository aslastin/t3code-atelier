# VCS and host plugins

A VCS plugin teaches T3 Code a version control system it does not ship. A
[host plugin](#host-plugins) adds a pull request host. Each is a folder with a `plugin.json`
manifest, an SVG icon, and optional wrapper scripts. The manifest maps T3 Code's operations to
commands your CLI already has. T3 Code runs them on the machine that hosts the environment.

## Install, update, and remove a plugin

1. Put the plugin folder on the environment's machine.
2. Open **Settings → Source control**. At the end of **Version Control** for a VCS plugin, or of
   **Source control providers** for a host plugin, enter the folder's path or pick it with
   **Choose folder…**, then choose **Import**. You can also run **Import VCS plugin** or
   **Import host plugin** from the command palette, which opens this page once the plugin is in.
   For a remote environment, all of these browse that machine's folders, not yours.

T3 Code checks the manifest and the files it names, runs the plugin's `check` command, and copies
the folder to `<T3 home>/plugins/<id>/`. Importing a folder with the same `id` again replaces the
installed copy. Edits to the original folder have no effect until you import it again.

A VCS plugin is listed under **Version Control**, and a host plugin with the other hosts under
**Source control providers**. Each list, and each command in the palette, imports its own kind
and refuses a folder that holds the other.

Each plugin shows whether it works. A plugin whose `check` fails, or reports a problem, is marked
**Unavailable**, with the failure or the problems under its name, and its repositories are not
detected. Fix the problem, then use the **Re-check** button on its row to check it again. The switch
turns a plugin off without removing it, and **Remove** deletes the installed copy. Importing a
plugin, turning it on or off, and removing it need permission to maintain the environment. The
mobile app shows the list and status only.

A repository is detected by a marker file, without running anything. T3 Code looks for each
marker in the project folder and every folder above it. When a Git repository is found too, the
one closer to the project folder wins; in the same folder, the plugin wins. Avoid installing two
plugins whose markers can sit in the same folder: only one of them owns it.

In a plugin's repository T3 Code does not walk or index the project's files: a large repository
or a network mount could make that slow or download every file. File mentions (`@`), the file
tree's filter, text search (`Ctrl+Shift+F` / `⌘⇧F`) and links by file name cover the files the
working copy changed instead, inside the project folder, and say so. The list comes from
`listChangedFiles`, or from `status` without it. With the revision either reports,
`findMergeBase`, `listRevisionFiles` and a branch `listRefs` marks `default`, it also has what the
branch's commits changed since it left that branch. Text search reads only listed files up to
1 MB. When a first read of many files on a mount takes over a few seconds, it shows what it has
found so far and keeps reading. A failing command shows its error there.

A [host plugin](#search-the-hosts-index) that searches its index adds the files nobody changed.
In `@` its files come below the changed ones, under the host's name and the ref its index
follows; choosing one that exists in the working copy inserts an ordinary mention, and one only
the host has opens beside the thread. In text search its lines come under **Published on** the
host, below the changed files' own. A published file opens in a read-only tab marked with the
host's icon, at the revision the index held.

While the plugin is off or its installed copy is invalid (until it is removed), in a project
folder outside Git that holds a plugin's checkout a level or two down, and in any other project
folder with a file system mounted at any depth below it, file search is not available, though `@`
still finds threads and models by name. Browsing the file tree one folder at a time still works,
though not expanding every folder at once, and a Git repository inside keeps its own search.

## Write a VCS plugin

```jsonc
{
  "protocol": "t3-plugin/1",
  "kind": "vcs",
  "id": "myvcs",
  "label": "MyVCS",
  "icon": "icon.svg",
  "check": ["./bin/check.mjs"],
  "detect": { "markers": [".myvcs/HEAD"] },
  "commands": {
    "status": ["./bin/status.mjs"],
    "listRefs": ["./bin/refs.mjs"],
    "commit": ["myvcs", "commit", "--all", "--file", "{messageFile}"],
    "push": ["myvcs", "push"],
    "pull": ["myvcs", "pull"],
    "diff": ["myvcs", "diff"],
    "log": ["myvcs", "log", "--format=%s", "-n", "20"],
    "createBranch": ["myvcs", "checkout", "-b", "{newRef}"],
    "renameBranch": ["myvcs", "branch", "-m", "{oldRef}", "{newRef}"],
    "fetchBase": ["./bin/fetch-base.mjs", "{ref}"],
    "fetchRemote": ["myvcs", "fetch", "--mine"],
    "fetchRefs": ["myvcs", "fetch", "--prefix", "{refPrefix}"],
    "forgetRefs": ["./bin/forget-refs.mjs", "{refsFile}"],
    "diffBranch": ["./bin/branch-diff.mjs", "{baseRef}"],
    "listCommits": ["./bin/commit-list.mjs", "{baseRef}"],
    "diffCommit": ["myvcs", "diff", "{revision}^", "{revision}"],
    "findMergeBase": ["myvcs", "merge-base", "{baseRef}", "HEAD"],
    "createWorktree": ["myvcs", "worktree", "add", "{worktreePath}", "-b", "{newRef}", "{baseRef}"],
    "removeWorktree": ["myvcs", "worktree", "remove", "{worktreePath}"],
    "attachWorktree": ["myvcs", "worktree", "add", "{worktreePath}", "{ref}"],
    "listWorktrees": ["./bin/worktree-list.mjs"],
    "listChangedFiles": ["./bin/changed-files.mjs"],
    "readFile": ["myvcs", "show", "{revision}:{path}"],
    "listRevisionFiles": ["./bin/revision-files.mjs", "{fromRevision}", "{toRevision}"],
    "listRemotes": ["./bin/remotes.mjs"],
    "renamePath": ["myvcs", "mv", "{oldPath}", "{newPath}"],
  },
}
```

- `id` is lowercase letters, digits, and dashes, and must match the folder name once installed.
  `git`, `jj`, `unknown`, and `auto` are taken.
- Only `check` and `status` are required. Every other command adds a feature, listed below.
- A command is named verb first, then what it acts on: `listRefs`, `createWorktree`,
  `diffCheckpoints`. A one-word command, such as `status` or `commit`, keeps its name. Host
  plugins follow the same rule, as `findByBranch` does.
- Commands are argument lists. No shell runs them, so on Windows a `.cmd` or `.bat` file is
  refused; use an executable or a script run by its interpreter. The first item is either `./`
  and a file in the plugin folder, or a bare name looked up on the server's `PATH`. Absolute
  paths are refused, and so is a `./` path that a symbolic link points outside the folder. The
  icon must also be an `.svg` file in the folder, at most 64 KB. It is shown as an image, so it
  does not take the theme's text color: give shapes an explicit `fill` or `stroke` and check the
  icon on both light and dark backgrounds. On web and desktop it marks the branches of the
  plugin's repositories; the mobile app shows them with the usual branch icon.
- A placeholder such as `{newRef}` is replaced inside an argument and never splits it into more
  arguments. Each command may use only its own placeholders, listed below, and `{repositoryRoot}`.
  Write `{{` and `}}` for a literal brace, as in `@{{upstream}}`.
- `detect.markers` are paths inside the repository's own metadata folder. Pick a specific one:
  `.myvcs/HEAD`, not `.myvcs`, if your VCS also keeps a folder of that name in the home directory.
- Commands run in the project folder with a clean environment: `PATH`, `HOME`, the locale, the
  temporary folder, and `SSH_AUTH_SOCK` are passed on, plus `T3_PLUGIN_DIR` and
  `T3_PLUGIN_PROTOCOL`.
- T3 Code runs up to four of a plugin's commands at once, apart from other plugins and Git; more
  wait for a free slot. Background work, such as `fetchRemote`, takes at most three of them.
  `listRemotes`, which a host plugin's lookups need first, has one more slot of its own.
- Most commands time out after 30 seconds. Checkpoint commands, and the patches the diff panel
  reads, get two minutes, as does `forgetRefs`, and `renamePath` ten. `fetchRemote` is stopped after five minutes.
  `commit`, `push`, `pull`, `fetchBase`, `fetchRefs`, `checkoutBranch`, `createWorktree`,
  `attachWorktree` and `removeWorktree` run as long as they need.
- A command succeeds when it exits with 0; its stderr is then ignored, so warnings there are
  harmless. When it fails, T3 Code shows the last line it wrote to stderr, up to 200 characters,
  as the reason. Make that line say what went wrong, and keep secrets out of it.
- A command fails when it writes more than 1 MB to stdout or to stderr; checkpoint diffs, the
  diff panel's patches, `listChangedFiles`, `listRevisionFiles` and `readFile` may print more. Keep progress output quiet.
- Long text, such as a commit message, is passed as a file.
- Output that does not match the contract below is an error. Settings shows the last one on the
  plugin's row. A field, command, or checkpoint strategy this server does not know is ignored and
  noted there, so a typo in a command name shows.

### Operations

Commands print JSON only where the result is structured. Optional fields are marked `?`.

| Command             | Placeholders                              | Prints                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| ------------------- | ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `check` (required)  |                                           | `{ "version", "problems": [string], "account"? }`. Runs in the plugin folder. `account` is who the plugin's tools are signed in as, shown in Settings. Settings shows each problem as the reason the plugin is unavailable, so say what to do, such as `Run myvcs login.`                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `status` (required) |                                           | `{ "ref": string \| null, "revision"?, "default"?, "hasPrimaryRemote"?, "files"?: [{ "path", "insertions"?, "deletions"?, "untracked"? }], "hasUpstream"?, "aheadCount"?, "behindCount"?, "aheadOfDefaultCount"? }`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `readHead`          |                                           | `{ "ref": string \| null }`: only the checked-out branch, `null` when HEAD is detached, as `status` reports it. T3 Code reads the branch far more often than the rest, such as for every thread in the sidebar when the window regains focus, so make it fast. Without it, T3 Code runs `status` for the branch.                                                                                                                                                                                                                                                                                                                                                                                    |
| `listRefs`          |                                           | `{ "refs": [{ "name", "current"?, "default"?, "remote"?, "remoteName"? }] }`. Without it, only the current ref is offered.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| `commit`            | `{messageFile}`, `{pathsFile}`            | Anything, or `{ "commitSha"?, "subject"? }`. `{pathsFile}` lists the files to commit, one per line: the selected ones, or every changed file. Without it, only "commit all" works.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `push`              |                                           | Anything, or `{ "branch"?, "upstreamBranch"? }`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `pull`              |                                           | Anything, or `{ "status"?: "pulled" \| "skipped_up_to_date", "ref"?, "upstreamRef"? }`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `diff`              | `{pathsFile}`, `{ignoreWhitespace}`       | The uncommitted changes as a Git-format patch, only of the files `{pathsFile}` lists; an empty one means every change.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `log`               |                                           | Recent commit subjects, one per line, newest first.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `createBranch`      | `{newRef}`                                | Anything. Start `{newRef}` from the checkout and switch to it, keeping uncommitted changes.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `checkoutBranch`    | `{newRef}`, `{baseRef}`                   | Anything. Switch the checkout to branch `{newRef}`, starting it from `{baseRef}`, a branch `fetchBase` printed, when there is none, as `git switch -c` does: the new branch tracks `{baseRef}`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `renameBranch`      | `{oldRef}`, `{newRef}`                    | Anything. Rename branch `{oldRef}` to `{newRef}`. T3 Code picks a `{newRef}` that `listRefs` does not list.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| `fetchBase`         | `{ref}`                                   | The ref or revision a worktree should start from, such as a remote-tracking ref. Bring `{ref}` up to date from the remote without changing the checkout or its files.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| `fetchRemote`       |                                           | Anything. Bring the remote branches you choose up to date, such as the user's own, without changing the checkout or its files. Run in the background, on the automatic fetch interval.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `fetchRefs`         | `{refPrefix}`                             | Anything. Bring the remote branches whose names start with `{refPrefix}` into `listRefs`; fetching more, such as the whole folder the prefix is in, is fine. Fail when the server has none, or the picker shows nothing happening.                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `forgetRefs`        | `{refsFile}`                              | Anything. Forget the remote branches listed in `{refsFile}`, one per line as `listRefs` names them, without touching the server, local branches or files. A branch that is already gone is not an error.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `diffBranch`        | `{baseRef}`, `{ignoreWhitespace}`         | A Git-format patch from the merge base with `{baseRef}` to the files in the checkout, so uncommitted changes count too.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `listCommits`       | `{baseRef}`                               | `{ "commits": [{ "revision", "parent"?, "subject", "time" }] }`: the commits made on the branch since it left `{baseRef}`, newest first. `time` is an ISO 8601 date and time in the extended form, ending in `Z` or an offset such as `-05:00`; `parent` is the revision `diffCommit` compares with.                                                                                                                                                                                                                                                                                                                                                                                                |
| `diffCommit`        | `{revision}`, `{ignoreWhitespace}`        | A Git-format patch of what the commit changed.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `findMergeBase`     | `{baseRef}`                               | The revision where the branch left `{baseRef}`, the one `diffBranch` starts from.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| `createWorktree`    | `{worktreePath}`, `{newRef}`, `{baseRef}` | Anything, or `{ "ref" }` when the VCS named the branch other than `{newRef}`. Create the checkout at `{worktreePath}`; T3 Code chooses it, as it does for Git.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `removeWorktree`    | `{worktreePath}`, `{force}`, `{keepRef}`  | Anything. `{force}` is `true` when local changes may be discarded, as with `git worktree remove --force`, and `false` otherwise. `{keepRef}` is `false` when no turn will check the branch out again: the worktree goes with its last thread and no other thread is on its branch, or T3 Code discards a checkout it has just made. It is `true` otherwise.                                                                                                                                                                                                                                                                                                                                         |
| `attachWorktree`    | `{worktreePath}`, `{ref}`                 | Anything. Check out the existing `{ref}` at `{worktreePath}`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `listWorktrees`     |                                           | `{ "worktrees": [{ "path", "ref"? }] }` with absolute paths; `ref` is the branch checked out there.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| `captureCheckpoint` |                                           | The new snapshot's revision.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `diffCheckpoints`   | `{fromRevision}`, `{toRevision}`          | A Git-format patch between the two snapshots. Must fail when either revision cannot be read.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| `restoreCheckpoint` | `{revision}`                              | Anything.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `deleteCheckpoint`  | `{revision}`                              | Anything.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `listChangedFiles`  |                                           | `{ "revision", "files": [{ "path", "status": "modified" \| "added" \| "deleted", "executable"?, "symlink"? }] }`; both flags are as at `revision`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `readFile`          | `{revision}`, `{path}`                    | The file's bytes, or a link's target. Exit with a non-zero code when it does not exist at that revision.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `listRevisionFiles` | `{fromRevision}`, `{toRevision}`          | `{ "files": [{ "path", "status": "modified" \| "added" \| "deleted", "external"?, "fromMode"?, "toMode"? }] }`: the files that differ between the two revisions. `fromMode` and `toMode` are the file's mode at each revision where it exists, `100644`, `100755` or `120000` for a link. `external` is `true` when only commits that came from elsewhere changed the file, such as a pull or a rebase onto another branch, and none made in this checkout. Files outside the folder the command runs in may be left out. A rewind needs `fromMode` for each file it brings back and refuses without it; a list longer than 500 files may leave modes out, since a rewind refuses that many anyway. |
| `unstage`           | `{pathsFile}`                             | Anything. Return the staging area to the checkout's revision for the paths `{pathsFile}` lists, one per line and relative to the repository root, and leave the files themselves as they are, as `git reset -- <paths>` does. A path may be a folder, meaning everything staged in it, or one no longer on disk. T3 Code runs it in the repository root after a rewind restores files with `changed-files` or `full`. Leave it out if your VCS has no staging area.                                                                                                                                                                                                                                 |
| `listRemotes`       |                                           | `{ "remotes": [{ "name"?, "url" }] }`. A [host plugin](#host-plugins) claims the repository by one of them. For a VCS without remote URLs, print `<id>://<repository>`. Runs in the repository root. T3 Code reads them once per checkout and again after 15 minutes, or when the plugin is turned on or rechecked.                                                                                                                                                                                                                                                                                                                                                                                 |
| `renamePath`        | `{oldPath}`, `{newPath}`                  | Anything. Rename the file or folder at `{oldPath}` to `{newPath}` in the same folder, tracked, untracked and ignored contents alike, as your VCS records a move. Runs in the repository root.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |

"Anything" means T3 Code reads nothing from the output unless it is a JSON object. Paths are
relative to the repository root and use `/`.

With `createWorktree`, `removeWorktree` and `listWorktrees`, **New worktree** is offered for the
plugin's repositories. A new worktree starts on a temporary branch; with `renameBranch`, T3 Code
renames it after the thread's first message, as it does for Git, and without it the branch keeps
its temporary name. T3 Code checks `status` before removing a worktree that is not forced. Cleanup passes `{force}`
`true` only for a worktree whose listed files its rule lets go, such as untracked files under
"tracked changes", and `false` for a clean one. Commits are your VCS's to keep: if removing a
worktree deletes its local branches, `removeWorktree` should exit with an error while one holds commits
that exist nowhere else. **Start from remote** is offered with `fetchBase`: T3 Code runs it in the
repository, then passes the ref it printed to `createWorktree` as `{baseRef}`. Commit, push and
pull are offered only when their commands exist. Without a typed message, T3 Code writes one as
it does for Git, from the files `status` lists and, when the plugin has it, the patch `diff`
prints. With `log`, the message follows your repository's recent subjects. **Commit on a new
branch** needs `createBranch`; T3 Code names the branch as it does for Git. Pull requests come
from a host: with `listRemotes`, a [host plugin](#host-plugins) that lists your VCS can serve the
repository. Sparse checkouts stay Git-only.

The branch picker runs `listRefs` and `listWorktrees` once when it opens. Its search, its next
pages and the diff panel's default base reuse that list for up to two minutes. Commands that change
branches or worktrees, `push`, `pull`, `fetchBase`, `fetchRefs` and `forgetRefs` drop it, so a
branch made in T3 Code shows at once; one made outside T3 Code shows when the thread's branch
picker opens again, and everywhere within two minutes.

T3 Code runs `fetchRemote` as it fetches a Git remote: while a client shows the repository, at
most once per **Settings → Maintenance → Background activity** Git fetch interval, which turns it off at 0.
A failure is logged and shown on the plugin's row, and the next try waits longer, up to 15
minutes. With `readHead`, a status refresh runs `status` once, and a second time when a
`fetchRemote` ended after the first read; reads of one checkout that overlap share one run. With `fetchRefs` and `listRefs`, the pickers for a new worktree's base and for the diff
panel's base offer **Fetch branches starting with "…"** for the text in their search, so a
server with more branches than a checkout can hold still lets you pick any of them. The lists
show what `listRefs` reports afterwards, filtered by what you typed. A prefix that is empty or
starts with `-` is refused. The mobile app shows the fetched branches.

With `forgetRefs` too, the lists keep only what was used. Once you pick one of the branches a
fetch brought in, in any of these pickers or in the mobile app's base branch, or base a worktree
on it, T3 Code forgets the others that fetch brought. A fetch nobody picked from is forgotten whole
after 24 hours. Branches the checkout had before the fetch, the ones `fetchRemote` brings, and
any branch picked once stay. When `forgetRefs` fails after a pick in a picker, T3 Code shows its
error, and the branches it left stay. Settings → Source control shows the plugin's last error,
also for a forget that ran in the background.

Renaming a file or folder in the Files panel runs `renamePath` once for it. When the command
fails, T3 Code shows its error and reads the folder again without retrying, since the command may
have moved entries already. Without `renamePath`, T3 Code renames on disk and reminds you to record
the rename in your VCS. Creating and deleting work on disk for every VCS.

The diff panel shows each turn's diff, and these views when their commands exist:

- **Uncommitted**, with `diff`: the patch it prints for an empty `{pathsFile}`.
- **Changes**, with `diffBranch` and `listRefs`: the branch against the base you pick from
  `listRefs`, or by default the branch it marks `default`, a remote one first.
- **Commits**, with `listCommits`, `diffCommit` and the commands of Changes: up to 100 of the
  branch's commits since the same base, each with its patch. Print at most 101: one more than T3 Code shows says the
  list goes on, and `listCommits` may print up to 1 MB. Without a default branch, only a base picked in
  Changes lists any.

Uncommitted and Changes show a new file your VCS does not track yet only if the patch adds it,
as Git's patch adds a new file: many tools leave untracked files out of their diff.

A patch prints nothing but file sections, each with Git's `a/` and `b/` path prefixes, up to
10 MB; anything else fails the view and shows on the plugin's row. Print an `index` line in each section
with hunks, as `git diff` does: the panel reloads the unchanged lines it shows around a change only
when the file's patch changes, and a change outside the hunks leaves a patch without it the same.
`{ignoreWhitespace}` is `true` while the panel's **Ignore whitespace** is on, as with
`git diff --ignore-all-space`, and `false` otherwise; without it the setting changes nothing.
The panel shows the unchanged lines around a change by reading the whole file with `readFile`,
at the revision each view starts from: the one `listChangedFiles` reports for Uncommitted, `findMergeBase`
for Changes, and a commit's `parent` for Commits. The newer side comes from the checkout, or from
`readFile` at the commit. A view without these cannot show them. A base or revision that starts
with `-` is refused. The mobile app shows Uncommitted and Changes, as it does for Git.

Within `t3-plugin/1`, new versions of T3 Code only add optional commands, optional output fields,
and optional placeholders, so a plugin keeps working as T3 Code updates. A manifest that uses a
newer command or placeholder, such as `{ignoreWhitespace}`, needs a T3 Code that knows it: an older
one ignores the command, or refuses the placeholder.

One change broke this rule: VCS commands once named thing first, such as `refList` and
`worktreeCreate`, were renamed verb first. A manifest that still uses an old name does not load,
and its row in Settings names the command to use instead, such as
``Rename `refList` to `listRefs`.``

When a project is a subfolder of the repository, a new worktree's thread works in the same
subfolder of the new checkout.

Storage cleanup removes a plugin's worktrees as it does Git's, when their thread is deleted,
inactive or settled. **Delete merged worktrees** applies when a host plugin serves the repository
and says the branch's pull request merged. The unchanged rule needs Git history, so it does not
apply. A worktree stays when:

- `status` lists a file, except one marked `"untracked": true` when cleanup keeps worktrees only
  for tracked changes.
- Cleanup is set to keep worktrees with any local files: `status` lists no ignored files, so
  cleanup cannot tell whether one, such as `.env`, is there.
- `status` reports an `aheadCount` above 0. If your VCS keeps a worktree's branch inside the
  worktree, report unpushed commits there, counted from the branch's base when it has no
  upstream, or they are lost with the worktree.
- It holds a repository of its own below its root. A checkout that is a file system mounted of
  its own, as a virtual checkout of a whole monorepo is, is not walked for these: only `status`
  decides there.
- Its thread is still live and the plugin cannot bring it back. A thread's next turn checks its
  branch out again with `attachWorktree`, so the repository's `listRefs` must still list that
  branch. Without both commands, cleanup removes only a deleted thread's worktree. If your VCS
  keeps a worktree's branch inside the worktree, have `listRefs` list every checkout's branches
  and have `removeWorktree` keep the branch where `attachWorktree` finds it. When `{keepRef}` is
  `false`, the worktree goes with its last deleted thread: skip that copy, or it stays behind in
  the repository's branches.

An empty folder that `listWorktrees` lists counts as the plugin's worktree, such as a virtual
checkout that nothing mounted again after a restart. Cleanup mounts it only once it is due, which
the thread and the host plugin tell without the folder, so a worktree that is not due stays
unmounted. It runs `attachWorktree` at the `ref` `listWorktrees` reports there, or at the thread's
branch when that entry has no `ref`, then the checks above. A worktree they keep stays mounted. If
`listWorktrees` fails, the worktree stays unmounted. If `attachWorktree` fails, the worktree stays
and **Last run** shows the command's error.

### Checkpoints

T3 Code snapshots each turn so you can see its diff and roll it back. `checkpoints` lists the
strategies T3 Code may use, in order, and it never uses one you did not list. Without the field,
a plugin gets every strategy its commands allow: `native`, then `changed-files`. `full` is used
only when listed. A thread's first snapshot tries them in that order. Later
snapshots in the thread try the strategy of the previous one first, because snapshots taken with
different strategies cannot be compared. After a fallback, the thread stays on the fallback, and
a new thread starts from the top of the list again.

- `native` uses `captureCheckpoint`, `diffCheckpoints`, and `restoreCheckpoint`. After each
  capture, T3 Code diffs the new snapshot against itself to make sure it reads back, and moves on
  to the next strategy if it does not. A native snapshot covers the whole repository, so it is
  used only for a project at the repository's root with no repository nested inside that keeps its
  own checkpoints. A project in a subfolder needs `changed-files` or `full` too: when a plugin
  lists only `native`, T3 Code warns as you add such a project and names it on the plugin's row. **Ignore whitespace** does not change its diffs. A revision must name one
  snapshot for good: never hand it out again once its snapshot is gone. Storage cleanup keeps a
  live thread's worktree that holds native snapshots, since the plugin may store them inside it.
- `changed-files` asks `listChangedFiles` for the changed paths and keeps a copy of them in a Git
  repository under T3 home. Only modified and added files are read, and deletions are recorded
  without reading anything. A new folder reported as one entry is read in full, except repositories and mounts
  inside it, and a rewind removes it whole, ignored files in it included: list untracked files
  one by one if your VCS can. Unchanged files
  are never read; when a diff needs their committed version, it comes from `readFile`. When
  `listChangedFiles` reported different revisions for two snapshots, such as after a commit or a
  pull, they compare only with `listRevisionFiles`. A turn's changes then leave out `external` files
  the turn did not change, as they leave out what a fetch brought in with Git. A revision move
  that changed more than 500 other files in the project's folder is not compared, and the turn
  says so. **Rewind** with **Revert files too** onto a snapshot taken on another revision
  restores the snapshot's files, what the commits and pulls since changed included, and leaves
  the revision where it is, as Git does: the commits stay, and their undoing shows as
  uncommitted changes. Without `listRevisionFiles`, or past 500 files changed in the project's
  folder, the rewind is refused and says why; it also needs `fromMode` for each file it brings
  back. With `unstage`, a rewind leaves nothing staged among the files it restored, as Git's does.
- `full` copies the whole thread folder into that Git repository. It reads every file, so on a
  network or FUSE mount it downloads the whole folder. Only list it if that is acceptable. A Git
  repository inside the folder is kept as its commit alone.

With `changed-files` and `full`, a rollback never removes a repository inside the folder, whether
Git's, a bare one, or another installed plugin's checkout, and never writes into or over one. When
it would have to, it is refused before anything changes.

If no listed strategy works, the turn has no checkpoint. Its changes cannot be shown or rolled
back, and the conversation says why.

### Example wrapper script

A wrapper turns your CLI's own output into the contract. This `status` script assumes a CLI that
prints porcelain lines such as `M src/app.ts`:

```js
#!/usr/bin/env node
import { execFileSync } from "node:child_process";

const branch = execFileSync("myvcs", ["branch", "--show-current"], { encoding: "utf8" }).trim();
const files = execFileSync("myvcs", ["status", "--porcelain"], { encoding: "utf8" })
  .split("\n")
  .filter(Boolean)
  .map((line) => ({ path: line.slice(2).trim() }));

process.stdout.write(JSON.stringify({ ref: branch || null, files }));
```

Make scripts executable (`chmod +x bin/*.mjs`) before you import the folder.

## Host plugins

A host plugin adds a pull request host T3 Code does not ship. T3 Code creates a pull request on
it, finds the pull request of a thread's branch and knows when it merged, marks it ready for
review and merges it, lists its pull requests on the **Pull requests** page, starts a thread on
one with its code, and shows links to it with the host's icons. Its pull requests open in the
browser on every client: there is no view of them inside T3 Code yet.

```jsonc
{
  "protocol": "t3-plugin/1",
  "kind": "host",
  "id": "myhost",
  "label": "MyHost",
  "icon": "icon.svg",
  "changeRequestIcon": "change-request.svg",
  "check": ["./bin/check.mjs"],
  "vcs": ["myvcs"],
  "remotes": { "match": "^myvcs://(?<repository>[^/]+)$" },
  "webUrl": "https://review.example.com",
  "changeRequestUrl": "{webUrl}/review/{number}",
  "fileUrl": "{webUrl}/{repository}/files/{ref}/{path}#L{line}",
  "search": { "requestsPerSecond": 2 },
  "changeRequest": { "singular": "pull request", "plural": "pull requests", "shortLabel": "PR" },
  "body": { "authoringHint": "hint.md" },
  "commands": {
    "createChangeRequest": ["./bin/create.mjs", "{base}", "{title}", "{bodyFile}"],
    "findByBranch": ["./bin/find.mjs", "{remoteBranch}"],
    "findByNumber": ["./bin/find.mjs", "--number", "{number}"],
    "markReady": ["./bin/ready.mjs", "{number}"],
    "mergeChangeRequest": ["./bin/merge.mjs", "{number}", "{method}"],
    "listChangeRequests": [
      "./bin/list.mjs",
      "{state}",
      "{involvement}",
      "{limit}",
      "{filtersFile}",
      "{cursor}",
    ],
    "searchEntries": ["./bin/search.mjs", "entries", "{requestFile}"],
    "searchContents": ["./bin/search.mjs", "contents", "{requestFile}"],
    "readFileAtRef": ["./bin/read.mjs", "{ref}", "{path}"],
  },
  "merge": { "methods": ["squash", "merge"], "messageFromBody": true },
  "list": { "filters": ["draft", "author"], "search": true, "reports": ["review"] },
}
```

The rules for `id`, commands, placeholders, timeouts and output are the ones for a VCS plugin,
except that a host's commands have no `{repositoryRoot}`, `createChangeRequest` runs as long
as it needs, and T3 Code runs up to two of them at once, one for background work. An `id` cannot
be a host T3 Code ships, such as `github`, or another installed plugin's.

- `vcs` lists the VCS kinds whose repositories the host serves: `git`, or a VCS plugin's `id`.
  With `git`, it adds a Git host.
- `remotes.match` is a regular expression tested against each of the repository's remotes. A
  remote it matches makes the host the repository's. For Git that is the remote's URL. For a
  VCS plugin it is what `listRemotes` prints. Its named groups, such as `repository`, become
  placeholders in the host's commands. Name groups with letters only. Keep the pattern plain:
  it is tested against every remote, and one that backtracks, such as a repeated group inside
  a repeated group, stalls T3 Code on a long remote. Keep two host plugins
  that serve the same VCS from matching the same remote: which of them gets the repository is
  then not defined. A host T3 Code ships keeps the remotes it recognizes, whatever a plugin's
  pattern matches. A forge on a host name of your own, such as a self-hosted GitLab, is
  recognized only by asking its CLI, and a pattern that matches its remotes takes them first:
  keep the pattern to the host's own remotes. On Git, the remote named `origin` decides the host, as it does for those
  hosts, and a remote is matched only when it names a host: a URL or `user@host:path`.
- `webUrl` is the host's address in the browser. Links come from it and from `changeRequestUrl`,
  never from the remote's address or from what a command prints, and the repository is listed
  under its host name. One host name has one host: a second plugin for it is refused, and a
  plugin must not take the host name of a forge T3 Code serves itself, such as a self-hosted
  GitLab.
- `changeRequestUrl` starts with `{webUrl}`, contains `{number}`, and may contain
  `{repository}`. T3 Code builds a pull request's link from it and recognizes a pasted link by
  it. Leave `{repository}` out when the host numbers pull requests across repositories. With
  it, `remotes.match` needs a group named `repository`: the repository's path on the host,
  which every remote the pattern matches must name. Repository paths are compared without
  regard to case. A path the link cannot carry as it is, such as one with `..` in it or `&` in
  a query, gets no link, and no pull request is created for it.
- `icon` is the host's mark, shown in Settings and on links to the host. `changeRequestIcon` is
  optional and marks its pull requests, `icon` when absent: links to them, and their rows in
  lists of pull requests, where it tells them from another host's. Both follow the rules for a
  VCS plugin's icon.
- `changeRequest` names what the host calls a pull request. Without it, T3 Code says "pull
  request" and "PR". T3 Code's own sentences know "pull request", "merge request" and "change
  request"; any other name reads as "pull request" there.
- `body.authoringHint` names a Markdown file in the plugin folder, at most 16 KB, that says how
  to write in the host's format. T3 Code gives it to the model that writes a pull request's
  title and body, next to the repository's own template, and agents read it before writing one
  with `pull_request_create`. T3 Code knows no place to read a pull request template from for a
  plugin host, so describe the expected shape in the hint.
- `merge.methods` lists the methods `mergeChangeRequest` takes, from `merge`, `squash`, `rebase`
  and `fast-forward`. In the app, **Merge** uses **Default merge method** when the host takes
  it, else the method last chosen on that device, else the first listed; an agent's merge that
  names no method uses the first. Set `merge.messageFromBody` when the host writes the merge commit's message from
  the pull request's description: then, with **Remove agent credits when merging** on, T3 Code
  leaves agent credits out of the description of a pull request it opens. Without it the
  setting does nothing for the host, and Settings says so.

| Command               | Placeholders                                                          | Prints                                                                                                                                                                                                                                    |
| --------------------- | --------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `check` (required)    |                                                                       | As for a VCS plugin.                                                                                                                                                                                                                      |
| `createChangeRequest` | `{base}`, `{title}`, `{bodyFile}`, `{remoteBranch}`, `{draft}`        | `{ "number", "url" }`. `{bodyFile}` holds the body. `{draft}` is `true` or `false`; without it, drafts are refused.                                                                                                                       |
| `findByBranch`        | `{remoteBranch}`                                                      | `{ "number", "url", "state": "open" \| "merged" \| "closed", "title"?, "base"?, "files"?, "updatedAt"?, "mergedAt"?, "closedAt"?, "draft"?, "mergeable"?, "mergeBlockedReason"?, "headSha"?, "conflicting"? }` for the branch, or `null`. |
| `findByNumber`        | `{number}`                                                            | What `findByBranch` prints, for pull request `{number}` in any state, or `null` when the host has none by that number.                                                                                                                    |
| `markReady`           | `{number}`                                                            | Nothing. Marks a draft ready for review. Needs `findByNumber`.                                                                                                                                                                            |
| `mergeChangeRequest`  | `{number}`, `{method}`, `{headSha}`?                                  | Nothing. Merges with one of `merge.methods`, or has the host merge it once it can. Needs `merge` and `findByNumber`.                                                                                                                      |
| `listChangeRequests`  | `{state}`, `{involvement}`, `{limit}`?, `{filtersFile}`?, `{cursor}`? | `{ "items": [...], "next"? }`: up to `{limit}` rows, most recently updated first. It also takes `{path}`?; see [the list](#list-pull-requests).                                                                                           |
| `listLabels`          | `{query}`, `{limit}`?                                                 | `{ "labels": [{ "name", "color"? }] }`: labels whose names match `{query}`, for the label filter. Needs `listChangeRequests`.                                                                                                             |
| `searchEntries`       | `{requestFile}`                                                       | `{ "ref", "indexRevision"?, "truncated"?, "entries": [{ "path" }] }`: files whose name or path matches the query.                                                                                                                         |
| `searchContents`      | `{requestFile}`                                                       | `{ "ref", "indexRevision"?, "truncated"?, "unsupported"?, "matches": [{ "path", "line", "text", "ranges"? }] }`: lines that match the query.                                                                                              |
| `readFileAtRef`       | `{ref}`, `{path}`                                                     | The text of the file at `{path}`, from the repository root, at `{ref}`: an exact revision or a named ref.                                                                                                                                 |
| `listChecks`          | `{number}`                                                            | `[{ "name", "status", "required"?, "url"?, "description"? }]`, the checks of pull request `{number}`'s head. Needs `findByNumber`.                                                                                                        |
| `listComments`        | `{number}`                                                            | `[{ "id", "author", "body", "createdAt", "editedAt"?, "url"?, "path"? }]`, pull request `{number}`'s published comments. Needs `findByNumber`.                                                                                            |

`createChangeRequest` and `findByBranch` run in the thread's worktree, or in the project folder
when the thread has none, and `findByNumber`, `listChecks` and `listComments` run in the project
folder. Every command but `check` is optional: without `createChangeRequest` the host only finds
pull requests, and without `findByBranch` T3 Code does not find a branch's pull request: one you
link is followed only through `findByNumber`. A `title` longer than 512 characters is cut.
`{remoteBranch}` is the branch's name on the remote for Git, and the
branch name T3 Code knows for a VCS plugin: map it in your script if the remote names it
differently. `findByBranch` is asked again as the thread works, so keep it quick. Its optional
`files` is every file the pull request changes, as `{ "path", "additions", "deletions" }`: with
it, a thread's pull request shows how many files and lines it changes, split into code, tests,
docs and the rest. Leave it out when counting is slow; a list of more than 5,000 files is not
counted. The optional `updatedAt`, `mergedAt` and `closedAt` are ISO 8601 times, or `null` for
none: when the pull request last changed, merged and closed. With `findByNumber`, T3 Code reads a linked pull
request by its number and follows it after its branch is gone, so print the same fields as
`findByBranch`, times included: a thread settles by them then. T3 Code takes one of the project
folder's remotes for its host: `origin` when it names a repository, even on a host T3 Code does
not know; otherwise the first remote a host claims. `findByNumber` runs only when
your host claims that remote, gets its named groups, and so reads that repository's pull
requests: one in another remote's repository, such as `upstream` in a fork, is not followed by
number. Without `findByNumber`, a linked pull request
is read through the branch of a thread that links it, and one whose branch is gone, or has lost
its branch on the remote, keeps the state T3 Code last saw. Both
`createChangeRequest` and `findByBranch` get a branch name and nothing that says where it was pushed, so on Git a branch pushed to another repository
than `origin`'s, such as a fork or a mirror, gets no pull request found or created.
`remotes.match` tells the two apart, so let it match every spelling of the repository's remote,
HTTPS and SSH alike. Without a `repository` group, a remote's host and path name the
repository, whatever its login or port. A branch whose pushes are set to go to another remote
(`pushRemote`) counts as pushed there. When the checkout has a remote named `upstream`, T3 Code
takes that repository as the project's, and a pull request found in `origin`'s is not linked to
the thread, unless the host numbers pull requests across repositories. T3 Code links a thread to its branch's pull request when it first
finds it open, and follows the thread's own branch: a pull request in a repository the project
only tracks is not linked, whether T3 Code found it or created it there. A pull request it
first finds already merged or closed is not linked. When the host prints no time for a merge or
a close, T3 Code takes the moment it first saw one on a linked pull request. Then a pull
request you link that T3 Code first reads already merged or closed does not settle its thread,
as one merged before it was linked does not; one T3 Code found open or created settles it. On a Git repository, **Delete merged worktrees**
removes a worktree whose branch is in the default branch, or whose pull request from the
worktree's branch was merged into the default branch with `headSha` the worktree's commit: print
`headSha` for a merged pull request too, or a squash or rebase merge is not recognized there.

With `createChangeRequest`, agents open the thread's pull request with `pull_request_create`, as on
a built-in host, and a draft when the command takes `{draft}`. A pull request already open for the
branch is returned as it is, even when the agent asked for a draft. Optionally, when the branch
already has an open pull request, `createChangeRequest` can print its `number` and `url` instead of
failing: T3 Code then returns that one and links it to the thread.

`markReady` and `mergeChangeRequest` give the thread's pull request row the **Ready** and **Merge**
buttons built-in hosts have there, and the same actions among the quick actions shown while Shift is
held, and to agents through `pull_request_update` and `pull_request_merge`. Both run in the project
folder. A plugin with either command, `listChecks` or `listComments`, and `findByNumber` also lets
agents read the pull request with `pull_request_read`: its state, draft, head commit and whether it
is mergeable, its checks from `listChecks` or else `mergeBlockedReason` in their place, and its
comments from `listComments`. Its description and diff are not read through a plugin. **Ready**
shows for a pull request the lookup prints with `draft: true`. **Merge** shows only while the lookup
prints `mergeable: true`: when it prints `false`, the row shows `mergeBlockedReason`, a few words
such as "Required checks have not started", instead; one longer than 200 characters is cut. `null`
in `mergeBlockedReason` or `headSha` reads as none. Right before merging, T3 Code reads the pull
request again with `findByNumber` and refuses to merge a draft or one no longer mergeable. A host
that merges later rather than at once can keep printing `mergeable: false` with a reason such as
"Waiting in the merge queue" until it has. An agent's merge names the head commit it expects, which
T3 Code compares with `headSha`: without it, agents cannot merge on the host. Give the command
`{headSha}`, the head that last read printed, if the host can refuse to merge another one: a commit
pushed between that read and the merge is otherwise merged too. After either action, T3 Code reads
the pull request again at once, so the row shows the new state.

With `findByNumber`, **Watch for changes** in the row's menu, and `watch_pull_request` for
agents, watch a host plugin's pull request as on a built-in host, with what the plugin reports.
The agent wakes once when the pull request is merged or closed. `findByNumber` is what keeps a
merged pull request found once its branch is gone. Each of these adds its event to the watch,
and the row's tooltip and the agent name only the events the plugin reports:

- **Conflicts.** Print `conflicting: true` in `findByBranch` and `findByNumber` while an open pull
  request conflicts with its base, and declare `"lookup": { "conflicting": true }` in the
  manifest. The row shows the conflict too.
- **Checks.** `listChecks` wakes the agent when checks fail or the required ones pass, and lets a
  watch last until checks finish. `status` is `pending`, `success`, `failure`, `cancelled`,
  `skipped` or `neutral`; `required` marks the checks a merge waits for, and without any, every
  check counts. Print `headSha` in `findByNumber` too: without it, a watch cannot tell that a push
  restarted the checks. Leave out a check the host has not started, and an optional one that may
  stay pending for good: a pending check keeps the thread working.
- **Comments.** `listComments` wakes the agent for new comments by anyone but the account `check`
  names. `id` stays the same when a comment is edited; `editedAt` makes an edit news again; `path`
  is the file of a comment on a line.

With neither `listChecks` nor `listComments`, a watch follows the lookups that keep the row current
and runs no command of its own; an agent's watch until checks finish is refused. With either, a
watch runs `findByNumber` and those commands every two minutes while a check is `pending`, and
every ten minutes otherwise. With `listComments`, also when the lookups show the pull request
changed, so print `updatedAt` for a comment to be read soon.

For a VCS plugin's repository, **Create PR** pushes the branch when it has unpushed work, then
opens the pull request against the branch `listRefs` marks as default. T3 Code does not read
the branch's diff for it, so the title and body are written from the thread, the `log`
subjects, and the changes the same action commits.
Report `aheadOfDefaultCount` in `status` to offer **Create PR** only when the branch has commits
of its own; without it, the action is offered on every branch but the default one.

### Check out a pull request

When `findByNumber` prints `head`, the branch the pull request is from, the pull request starts a
thread with its code, in the project folder or in a worktree of its own, as on a built-in host:
type its link or `#number` in a new thread's branch picker, or use a row's context menu on the
**Pull requests** page; the mobile app's row offers the worktree. The thread links the pull
request. Agents read `head` with
`pull_request_read`, and can start a thread on a worktree of it.

The repository's VCS checks the branch out, so only an open pull request is checked out: a
merged one's branch is usually gone. On Git, T3 Code fetches `head` from the project's remote.
For a pull request from another repository, such as a fork, print `null` in `head`: T3 Code would
check out this repository's branch of that name. A VCS plugin needs `fetchBase`
to fetch it, then `createWorktree` for a worktree, or `checkoutBranch` for the project folder.
A branch kept from an earlier checkout goes into a new worktree with `attachWorktree`.
A worktree already on the branch is used again and updated with `pull`. It holds the pull
request's code once `status` reports no `aheadCount` or `behindCount`, and a `pull` that prints
`upstreamRef` must name the ref `fetchBase` printed. Checking out in the
project folder refuses while tracked files have uncommitted changes.

### List pull requests

With `listChangeRequests`, the **Pull requests** page, the mobile app's list and agents'
`pull_request_list` show the host's pull requests, and its **Host** filter offers the host. A
row opens in the browser, and its context menu [checks it out](#check-out-a-pull-request). The
command runs in the project folder and lists that repository's pull requests:

- `{state}` is `open`, `closed`, `merged` or `all`.
- `{involvement}` is `reviewing`, `authored` or `all`, as on GitHub: a review is requested
  from the account and not given yet, the account wrote it, or any. The account is the one
  `check` prints as `account`; without it the page shows the host as signed out.
- `{filtersFile}` names a JSON file with the page's filters: `draft` (`only` or `hide`),
  `review`, `checks`, `labels` (groups that must each match), `excludedLabels`, `author` (`@me`
  arrives as the account) and `query`, the search text. `list.filters` names the ones the
  command applies, and `list.search: true` says it searches. T3 Code applies the others to the
  rows it gets.
- `{cursor}` is empty for the first page. Print `next`, up to 128 letters, digits and `_.:~+-`,
  when there are more rows: the next page gets it as `{cursor}`. Without `{cursor}` the page
  shows only the first page.
- `{path}` is the project folder within the repository, empty at its root. With it, projects in
  different folders of one repository list their own pull requests, and a folder inside another
  selected one is not read again.

Each row is `{ "number", "url", "title", "state", "author": { "login", "name"?, "avatarUrl"? },
"head", "base", "updatedAt", "createdAt"?, "draft"?, "reviewRequested"?, "review"?, "checks"?,
"labels"? }`. `head` and `base` are branches as the remote names them: what `git fetch` takes
for Git, and `fetchBase` for a VCS plugin. `review` is `approved`, `changes-requested`,
`review-required` or `none`;
`checks` is `passing`, `failing` or `pending`; `labels` are `{ "name", "color"? }` with a hex
color; `reviewRequested` says a review is requested from the account. A field left out leaves
its column empty. Name the ones the rows print in `list.reports` (`review`, `checks`): T3 Code
takes the others as unknown, so a filter on them leaves the rows out, and hides it when no host
says it. A row listed under `reviewing` counts as waiting for the account's review, and one
listed under a `draft: only` the command applies counts as a draft. Without `avatarUrl` the row
shows the login's first letter. Authors to filter by come from the rows
listed, and labels too unless `listLabels` finds them on the host. A failed list shows the
command's last stderr line beside the project, and the server log keeps its arguments.

### Search the host's index

In a VCS plugin's repository, search covers the files the working copy changed. A host that
indexes the repository can add every published file without T3 Code reading the checkout:
`searchEntries` answers `@`, and `searchContents` answers text search. Each is optional and
works without the other. A Git repository is not searched through its host: built-in search
covers it.

Both run in the project folder and read their request from `{requestFile}`, a JSON file:

```json
{
  "repositoryRoot": "/work/app",
  "projectPath": "services/api",
  "query": "refreshSession",
  "limit": 100,
  "caseSensitive": false,
  "wholeWord": false,
  "regex": false
}
```

`projectPath` is the project's folder from the repository root, `""` at the root. Search only
below it, and apply `limit` after that: results from elsewhere in the repository are dropped,
so a limit applied first could leave none. The three text options come with `searchContents`
only. `searchEntries` matches names and paths without regard to case and prints files, not
folders.

Print paths from the repository root. `ref` is the ref the index follows, such as `main`.
`indexRevision` is the revision the index held for this answer; print it when the index can
name one. `truncated` says more matched than was printed. In a match, `line` counts from 1,
`text` is the whole line, and `ranges` are the places the query matched in it, each
`[start, end]` counted in characters from 0 with the end left out. Without `ranges` the line
shows unmarked.

When the index cannot honor an option for a query, such as a regular expression in a dialect it
does not take, print `"unsupported": ["regex"]` (or `"caseSensitive"`, `"wholeWord"`) and no
matches. T3 Code then says the host cannot search with that option and keeps the local results.
A command that fails shows its last stderr line beside the host's name, and local results stay.
A search still running after 15 seconds is stopped and counts as failed.

T3 Code never asks the host for a bare `@`, waits for a pause in typing, and sends only the
newest query of each input field. `search.requestsPerSecond` caps how often it starts one of
these three commands, across projects and clients of the environment; set it when the host
limits requests. Requests that are the same while one is running share its answer. Listing
results never reads a file from the host.

A result opens in one of two ways, so a plugin that searches needs `readFileAtRef` or `fileUrl`:

- With `readFileAtRef`, T3 Code reads the selected file and shows it in a read-only tab, with
  the matched line marked. It asks for `indexRevision` when the search printed one, so the line
  is where the index saw it. A file over 1 MB shows its beginning.
- Without it, `fileUrl` opens the host's page for the file. The template starts with
  `{webUrl}` and takes `{path}`, from the repository root, `{ref}`, the revision or the ref,
  and optionally `{repository}` and `{line}`. Put `{line}` after a `#`: a link to a file with
  no line known leaves the fragment out.

A plugin with both reads the file and offers the link in the tab. When a search prints no
`indexRevision`, the matched line may have moved since, so the tab shows the line as indexed
and **Open current version** reads or opens the file at `ref` without marking a line.

# T3 Code Atelier

## What this is

T3 Code Atelier is an unofficial personal fork of [T3 Code](https://github.com/pingdotgg/t3code).
It is not affiliated with or endorsed by T3 Tools Inc.

There are no prebuilt app binaries. Build the app from source. The fork's releases carry only the
`t3` CLI archives that [SSH environments](#ssh-environments) download.

## Differences from upstream

Each finished fork feature is numbered here, in the order it was finished.

1. **Atelier identity.** The app is named **T3 Code (Atelier)**, uses the Atelier icon from
   `assets/atelier/`, and has its own bundle id (`io.github.aslastin.t3code-atelier`), data
   directory (`~/.t3-atelier`), and Electron profile
   (`~/Library/Application Support/t3code-atelier`), so it runs next to the official app. Inside
   the app, a bordeaux leather strip with a brass stitch tops the sidebar, and the send button is
   a leather disc with a stitched ring and a brass arrow. **Settings → Appearance → Environment
   identification** switches them to a version pill or turns them off.
2. **Thread topics.** A project's threads can be filed under named topics with **Move to topic**,
   in the thread menu of either sidebar mode, the chat header, and the command palette. The boring
   sidebar shows topics as headers in a project's folder: rename, reorder, and collapse them, drag
   threads in and out, and start a new thread in a topic. A collapsed topic shows a dot with its
   most urgent thread status. Agents can file threads under a topic too. The sidebar's project
   filter also picks topics, and No topic, under each project. The ungrouped sidebar and the chat
   header name a thread's topic next to its project.
   Each topic's `#` mark takes its own color, kept across renames, so threads of one topic stand out in a mixed list.
   A topic's own menu opens from its header in the boring sidebar, from its row in the project filter (the **⋯** button or a right-click), and from a right-click on its name in the chat header.
   It holds New thread in topic, Rename topic…, Color, Move up, Move down, Settle topic and Disband topic, so the ungrouped sidebar manages topics through the filter.
   **Color** picks the mark's color, Gray to mute it or Automatic to go back.
   A topic can be made before its threads: **+** on a project's row in the filter, or **New topic…** in a project folder's menu.
   A topic stays until you disband it, even with no threads left.
   A topic that never had a thread shows its header in its folder; one whose threads are all settled shows it only while the filter picks it, so you can start a thread there.
   **New thread in…** in the command palette lists each project's topics as `project / topic`.
   Removing a project deletes its topics, and the removal dialog counts them.
   **Settings → Projects** has a **Topics** section with all of a project's topics, including empty ones and ones whose threads are all settled, each with its thread count.
   There you can rename a topic in place, pick its color, move it up or down, disband it with Undo, or add one with **New topic**.
   A project open in several environments lists each environment's topics on their own, since a topic lives in one environment.
3. **[Plan mode](#plan-mode).** Refine a proposal, then implement it in the current thread or a new thread in the same checkout.
4. **Reasoning effort in model mentions.** Picking a model in the composer's `@` menu lists its
   reasoning levels in the same menu, and the chip reads **Model · Level**. Click the level to
   change it. The agent reads the exact model and level from each mention.
5. **Markdown links in the composer.** Typing `[label](https://…)` shows the label as a link with
   the site's icon, and its Markdown returns while the caret is inside it. Select text and use
   **Insert Link** (⌃⌘K on macOS, set in **Settings → Keybindings**) to link it.
6. **Line comments in read-only files.** Read-only file previews, including large paged and
   truncated ones, take line comments like the editor: select lines or drag the `+` over a range
   to attach a comment and its source to the next message. Added comments on files, diffs, and
   pending pull request reviews have **Edit** next to Delete, and saving keeps the comment's place
   in the composer.
7. **[Telemetry controls](./docs/user/telemetry.md).** Choose product analytics, T3 Connect tracing, or your own OpenTelemetry receiver per environment and pause all exports with one switch.
8. **[VCS and host plugins](./docs/user/vcs-plugins.md).** Import a plugin folder in **Settings →
   Source control & issues** to work with a version control system T3 Code does not ship: branches,
   commits, push and pull, worktrees, and each turn's diff and rollback. In its repositories, file
   search covers the files the working copy and its branch changed, so a large or mounted checkout
   is never read in full. The branch picker reads a plugin's branches once when it opens, and its
   search, its next pages and the diff panel's base reuse them. When a worktree goes with its last
   thread, a plugin can drop its branch too, unless another thread is on it. Storage cleanup mounts
   a virtual worktree a restart left unmounted once it is due, then removes it as usual. A host
   plugin adds a pull request host: create a pull request, or have the agent open one, see when a
   branch's one merged, mark it ready or merge it from the thread, watch it so the agent wakes for
   its checks, comments, conflicts, merge or close, list its pull requests on the Pull requests
   page, start a thread on one with its code, and open it in the browser. A host plugin that
   searches its index adds the published files to `@` and to text search, and opens them read-only
   beside the thread.
9. **[Diff panel views for VCS plugins](./docs/user/vcs-plugins.md#operations).** A plugin
   that declares the commands gets the diff panel's Uncommitted, Changes (against a base you pick)
   and Commits views, and the unchanged lines around a change expand as with Git.
10. **Files panel entries.** Create, rename, and delete files and folders from the Files panel's
    menu, its header, or F2, typing names in the tree. Git and VCS plugins with `renamePath` record
    renames, so tracked files stay tracked, and open files and their unsaved edits follow them.
11. **[Remote branches for VCS plugins](./docs/user/vcs-plugins.md#operations).** A plugin with
    `fetchRemote` keeps its remote branches current in the background, on the Git fetch interval.
    One with `fetchRefs` adds **Fetch branches starting with "…"** to the ref pickers, so a branch
    the checkout never fetched can still be picked as a base. One with `forgetRefs` then forgets the
    branches such a fetch brought that nobody picked.
12. **Readable long branch names.** Ref pickers start each name with its path and cut the end of
    its folder first, so the last segment stays whole. A search underlines its match, keeps the
    matched folder in view, and folds folders typed from the start of the name into `…`, so the
    rest of each name lines up.
13. **[SSH environments](#ssh-environments).** An SSH environment runs the fork's own `t3` server,
    downloaded from this repository's releases, so fork features work on the remote host. It keeps
    its data in `~/.t3-atelier` and listens from port 4773, next to an official T3 Code server on
    the same host, and the app pairs only with a fork server.
14. **[Welcome page for any computer](./docs/user/welcome-page.md).** The computer name in
    "Setting up …" on the Welcome page picks which connected environment to set up, so the agents,
    projects, and agent history of another computer, such as an SSH environment, can be set up and
    imported from there.
15. **Resizable project content search.** Drag an edge or a corner of the project content search to make it larger, up to the window minus a margin, while it stays centered.
    The size is remembered on this device, and double-clicking an edge restores the default.
16. **[Link icons](./docs/user/appearance.md#link-icons).** In Settings → Appearance, set your own icon for a site, all of its subdomains, or a part of it, and links to it in messages and the composer show that icon.
    The most specific rule wins, each environment keeps its own rules, and a change shows at once on links already on screen.
    Export an environment's rules as a `.zip`, and import a set from a `.zip` or a folder, with a preview that keeps or replaces your existing rules.

### Plan mode

Enable **Settings → Labs → Plan mode** to plan with a supported provider. Select **Plan** and describe
the task. The agent proposes a plan or asks for a decision it needs. Use **Refine** to revise
the proposal, then **Implement** to build it in the current thread. **Implement in a new thread**
starts a fresh conversation in the same checkout with only the final plan. Both actions send the
full Markdown and keep the selected permissions. **Plan implementations** in the right panel
keeps the links to threads started from earlier revisions. In each implementation thread,
**Plan discussion** links back to the original conversation. See the [composer guide](./docs/user/composer.md#plan-mode).

Plan keeps project files read-only for the agent and its research subagents, including in Auto and Full access.
A local T3 research task inherits Plan and shares the checkout.
The provider controls its native tools and T3 checks its own MCP calls.
Claude and Codex also run the tools of other MCP servers, from T3 settings or the provider's own config, when the server marks them read-only (`readOnlyHint`).
A tool without that mark counts as a write and waits for Build.
Cursor and OpenCode leave other MCP servers for Build.
Claude can write its proposal to its own plans directory.
Third-party ACP agents must honor their native Plan mode for operations they execute outside the ACP client.

Local tests with Codex Luna and Claude Haiku covered proposing a plan, asking for missing
information, and answering directly in Build. The web client was tested with Codex for
refinement and implementation in the current thread, and with Replay for implementation in a new
thread. Mobile coverage is limited to local tests of mode selection and queued messages. The
desktop-to-mobile handoff remains unverified on iOS and Android. **Agent device access** is
optional for acceptance.

## Build the macOS app

Requirements:

- [Vite+](https://viteplus.dev/guide/), which provides the `vp` command:
  `curl -fsSL https://vite.plus | bash`. `vp` installs the Node version pinned in `package.json`.
- Xcode Command Line Tools: `xcode-select --install`.
- Rust through [rustup](https://rust-lang.org/install).

From the repository root:

```sh
vp i
vp run dist:atelier:dmg
```

It builds only a commit of `origin/main`, with no local changes, and fetches `main` to check.
Try a branch in development mode instead (see [Development mode](#development-mode)). The DMG is
written to `release/`. The build is unsigned and targets the host architecture by
default. Pass `--arch` for another target, for example `vp run dist:atelier:dmg --arch x64`.
Cross-architecture builds need the matching Rust target
(`rustup target add aarch64-apple-darwin x86_64-apple-darwin`).

If you copy the DMG to another Mac instead of building it there, macOS may refuse to open the
unsigned app. Clear the quarantine flag after installing:

```sh
xattr -dr com.apple.quarantine "/Applications/T3 Code (Atelier).app"
```

## Install alongside the official app

T3 Code (Atelier) and the official T3 Code can be installed and run at the same time. They have
separate app bundles, databases, settings, secrets, logs, and worktrees. The Atelier data lives in
`~/.t3-atelier` (`T3CODE_HOME` overrides it), and its bundled `t3` CLI launcher is
`~/.t3-atelier/bin/t3`.

The first launch starts with empty data: projects, threads, and settings from the official app are
not imported.

Both apps register the `t3code://` link scheme, so macOS opens external `t3code://` links (pairing
links, Codex sign-in handoff) in only one of them.

Both apps read the same managed policy (`/Library/Managed Preferences/com.t3tools.t3code.plist` on
macOS), so settings an organization locks for T3 Code apply to the Atelier app too.

## Rebuild and update the installed app

Local builds have no update feed, so **Check for updates** stays disabled and there is no
auto-update. To update, rebuild and replace the app. Your data lives outside the app bundle, in
`~/.t3-atelier` and `~/Library/Application Support/t3code-atelier`, so replacing the app keeps
threads, projects, and settings.

`vp run dist:atelier:dmg` versions the build as `<upstream version>+atelier.<N>`, for example
`0.1.11+atelier.12500`. The upstream version comes from `apps/desktop/package.json`. `N` is the
build number that `scripts/atelier-build-number.sh` computes from the history: the commits on the
first-parent line of the built commit that change anything but docs, CI, agent skills, and
top-level Markdown. Nobody sets it. Every change to the app or its server, a feature, a fix, or a
sync with upstream, gives the next merge a higher `N`, and one version always names one build,
which [SSH environments](#ssh-environments) rely on: a host keeps the server of a version once it
has downloaded it. A build from another branch could share its `N` with a later `main` build of
other code, so `dist:atelier:dmg` refuses one. Keeping the upstream version in front keeps client and server version checks
working as for upstream, and Atelier never edits the `package.json` versions, which upstream
releases change.

Agents follow these steps through the `atelier` skill in `.agents/skills/atelier/`: finishing a
feature, updating the app after a merge, building and installing it, publishing CLI archives, and
syncing with upstream.

```sh
git switch main
git pull
vp i                              # dependencies may have changed
vp run dist:atelier:dmg
```

Then quit T3 Code (Atelier) with Cmd+Q, open the new DMG from `release/`, drag the app to
**Applications**, and choose **Replace**. Database migrations run on the next launch.

electron-builder drops `+atelier.<N>` from the DMG file name (`T3-Code-<upstream version>-<arch>.dmg`,
so each build overwrites the last) and from the version Finder shows. The app's About panel shows
the full version.

A build can migrate the database forward, so an older build may not open the newer data. Before a
big update, quit the app and back up the data with `cp -R ~/.t3-atelier ~/.t3-atelier.bak`. Old
DMGs pile up in `release/`; delete the ones you no longer need.

## SSH environments

An SSH environment added in T3 Code (Atelier) runs the fork's server on the remote host, so fork
features work there too. The host needs the same tools as for upstream (see
[Desktop-managed SSH](./docs/user/remote-access.md#desktop-managed-ssh)): Linux on x64 or arm64
with glibc, or an Apple Silicon Mac.

On the first connect after an update the app downloads the `t3` CLI archive of its exact version
from this repository's [releases](https://github.com/aslastin/t3code-atelier/releases). The
server's data and its downloaded runtimes live in `~/.t3-atelier` on the host, so an official
T3 Code server can run on the same host with its own `~/.t3`. The fork's server listens from port
4773 up, away from the official launcher's 3773. The app reuses, pairs with, and sends saved
credentials only to a server that reports a `+atelier.N` version.

A bare `t3` on the host is the official one and works on `~/.t3`. To manage the fork's server there,
for example to list or revoke sessions, run the downloaded executable with its home:

```sh
~/.t3-atelier/runtime/versions/<version>/t3 auth session list --base-dir ~/.t3-atelier
```

### Rolling back

A reconnect replaces the host's server only with a newer version, because a newer server may
already have migrated the database. Installing an older app therefore leaves the newer server
running. To get rid of a bad version:

- **Roll forward (preferred).** Revert the bad commit on `main` in a pull request, publish the
  release, and install the app built from that commit. The next connect replaces the
  bad server the app started. A server that a boot service runs on the host keeps
  running until you update it there.
- **Quick rollback.** Install the older app, switch the environment off in
  **Settings → Environments**, which stops the server the app started on the host, and switch it
  back on to start the older one. The older server may fail to read data the newer one wrote, so
  prefer rolling forward when you can.

A bad upstream version (after a sync) can only be rolled back the quick way: a build with a lower
upstream version never counts as newer, whatever its `N`.

### Publish CLI archives

An installed build finds its archive only after a release of the same version exists. Publish one
after every merge that changes the app or its server. The workflow builds the tip of `main` and publishes only when
it is the commit you built the app from. These releases also feed every other update of the fork's
`t3`: `t3 update` on a host and a server updating its own runtime look only at this repository's
releases, never upstream's. From the checkout you built:

```sh
gh workflow run atelier-release.yml -R aslastin/t3code-atelier --ref main -f sha="$(git rev-parse HEAD)"
```

The **Atelier release** workflow builds the archives for linux-x64, linux-arm64 and darwin-arm64 on
GitHub's runners, smoke-tests them, and publishes `v<upstream version>+atelier.<N>` with
`SHA256SUMS`. It refuses a `sha` that `main` has moved past; then rebuild the app from the new
tip. It also refuses a version that already has a release, since nothing the app ships changed
since then, and an `N` that is not above the last release of the same upstream version, which a
sync that drops fork commits could cause. Run from another branch, it only builds and tests,
without publishing. Archives are unsigned; the macOS one is signed ad hoc.

The fork runs no other workflows. Upstream's need runners and secrets the fork does not have, and
its bots would label and close the fork's issues, so they are disabled in **Actions**. A sync can
bring new upstream workflows; disable them too:

```sh
gh workflow list -R aslastin/t3code-atelier --all   # anything active except "Atelier release"
gh workflow disable <name or id> -R aslastin/t3code-atelier
```

## Development mode

```sh
vp run dev          # server + web
vp run dev:desktop  # Electron app
```

Both run from source with hot reload. In a git worktree, state lives in that worktree's `.t3`;
a plain clone uses `~/.t3/dev` unless you pass `--home-dir`. A new worktree's first start seeds a
read-only copy of recent data from the installed Atelier app (`~/.t3-atelier`), or from the
official app (`~/.t3`) if Atelier has no data yet. `vp run migrate-dev-db` refreshes it from the
same source. Dev never writes to either live install. That state's worktrees go to
`~/.t3-dev-worktrees/<repository>/<worktree>`, outside the checkout, so tools that walk the
repository never reach them (`T3CODE_WORKTREES_DIR` overrides it). See
[docs/operations/00_development.md](./docs/operations/00_development.md). The desktop app shows the
blue blueprint icon in development mode. This is intentional and keeps it apart from installed
builds.

## Syncing with upstream

The fork follows upstream by merging it into `main` once a week, right after a preview of what
is coming. A merge keeps the fork's own commits as they are, so each upstream change is resolved
once and old fork commits are never replayed. The preview changes nothing and shows the conflicts
ahead:

```sh
git remote add upstream https://github.com/pingdotgg/t3code.git  # once
git fetch --multiple upstream origin
git log --oneline origin/main..upstream/main                      # what is coming
git merge-tree --write-tree --name-only --no-messages origin/main upstream/main   # conflicts
```

The sync itself merges in a separate worktree, so the branch you build from stays untouched until
you decide:

```sh
git worktree add -b atelier/sync-<date> ../t3code-atelier-sync origin/main
cd ../t3code-atelier-sync
git merge --no-ff upstream/main   # resolve conflicts here
vp i
vp run check:changed origin/main
vp test run $(git diff --name-only --diff-filter=d upstream/main HEAD -- '*.test.*')   # fork's tests
```

`check:changed origin/main` checks what upstream changed. The last line runs the tests the fork
added or changed, which tell you that each fork feature still works on top of the new upstream
code. Also look at what upstream changed in files the fork edits, and at any new code that names
the official app's data directory, bundle id, or profile: it can make Atelier use `~/.t3` without
causing a conflict or a failing test.

If everything passes, keep a tag to return to and push the merge onto `main`:

```sh
git tag atelier/pre-sync-<date> origin/main
git push origin HEAD:main atelier/pre-sync-<date>
```

Syncs are the one change that reaches `main` without a pull request. The repository's pull
requests land only by squash or rebase, and either would flatten upstream's history into the
fork's and break the next merge. The branch starts at `origin/main`, so the merge's first parent
is the fork's `main` and a sync raises `N` by one. To undo a sync, force-push the tag back onto
`main`; reverting the merge would make the next one skip everything it brought.

The `atelier` skill runs these steps, and a weekly scheduled run does the preview and the sync up
to the report: it never pushes. The skill also lists the rules for resolving conflicts. Keep fork
changes in their own files where possible (like this one and `assets/atelier/`), behind a
one-line hook in upstream code, so merges stay conflict-free.

## Working on the fork

New fork features follow the same path, so Issues and pull requests keep their history:

1. **Idea.** Open-ended ideas start in
   [Discussions → Ideas](https://github.com/aslastin/t3code-atelier/discussions/categories/ideas).
2. **Issue.** Once you agree what to build, open an issue with the **Fork feature** form: the
   problem, the proposed behavior, and what is out of scope. The form labels it
   `atelier-feature`. A follow-up to an existing feature gets its own issue and names the feature
   it extends. Deferred work gets an issue too, like
   [#6](https://github.com/aslastin/t3code-atelier/issues/6).
3. **Pull request.** Branch `atelier/<short-name>` from `main`, title it `feat(atelier): …`, put
   `Closes #N` in the description, and label it `atelier-feature`. `main` accepts changes only
   through pull requests.
4. **Finish.** A finished feature gets the next number and an entry in "Differences from
   upstream". Follow-ups extend the existing entry.

Fork-only fixes, docs, and upstream syncs need no issue and no label.

Problems that also happen in the official app are fixed here first and offered upstream later.
Their issues live in this repository too and carry `upstream-candidate`. When upstream ships an
equivalent change, the issue gets `upstream-merged`, and the next sync drops the fork's copy.
An `upstream-candidate` that adds behavior users see is also a fork feature: it carries
`atelier-feature` too and gets a number and an entry in "Differences from upstream". When it
is `upstream-merged`, its entry leaves the list and its number stays used.

Every issue carries one priority label, proposed in its draft and confirmed with the text:

- `priority: high` gets in the way of daily work, or risks losing data.
- `priority: medium` is noticeable, but there is a workaround.
- `priority: low` is a rare scenario or a cosmetic problem.

An issue that only tracks a plan, like
[#19](https://github.com/aslastin/t3code-atelier/issues/19), carries `epic` instead: its list
gives the order of the work it tracks. An issue with neither label has not been assessed yet.

`label:atelier-feature` lists every fork feature, `label:upstream-candidate` lists what is
waiting to go upstream, `label:"priority: high"` lists what to do first, and `label:epic` lists
the plans.

### Translations

The fork's strings live in their own catalogs, `apps/{web,mobile}/src/i18n/translations/atelier/<locale>.json`, and each client loads them together with upstream's catalog for the locale.
Upstream's catalogs, `apps/{web,mobile}/src/i18n/translations/<locale>.json`, stay exactly as upstream wrote them, so a sync never conflicts in a catalog: never edit or regenerate them.
After you add or change a string, run `vp run i18n:generate` in `apps/web` and in `apps/mobile`, then translate the new keys in every `atelier/<locale>.json`.
The command runs `gt generate` on a scratch copy of both catalogs and writes only the fork's: every key the source uses that upstream's catalog lacks.
A key that upstream's catalog held before, such as a string a sync dropped while the fork still uses it, keeps its translation from git history.
`vp run i18n:check` checks both catalogs together against the source.
The desktop main process has no fork strings and no fork catalogs; split its catalogs the same way before adding one (`scripts/atelier-i18n-catalogs.ts`).

## Known limitations

- T3 Connect is disabled in a fresh clone, and passkeys need a signed, provisioned app. Expect
  neither to work in an unsigned Atelier build. For remote access, use your local network or
  Tailscale.
- The mobile app is not supported.
- Run by hand on a host, the fork's `t3` uses `~/.t3` like the official one unless you pass
  `--base-dir ~/.t3-atelier`, and `t3 service install` replaces the official boot service. SSH
  environments are not affected.
- Thread topics don't merge across environments. When one repository is open on several
  machines, same-named topics show twice in its folder, and a thread can't join another
  machine's topic. Setting the project's grouping to **Keep separate** gives each machine its own
  folder. See [#6](https://github.com/aslastin/t3code-atelier/issues/6).

## License and trademarks

The code is MIT-licensed. [LICENSE](./LICENSE), with its T3 Tools Inc. copyright notice, is kept
unchanged. Third-party components keep their own licenses.

"T3 Code" and the T3 logo belong to their respective owners. The Atelier icon is a derivative
work made for this unofficial fork.

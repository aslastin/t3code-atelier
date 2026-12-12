---
name: atelier
description: Maintain the T3 Code Atelier fork. Use when the user starts or finishes a fork feature, asks what to do after a pull request is merged, asks to build, rebuild, install, or update the T3 Code (Atelier) app, asks to publish a release, or asks to sync the fork with upstream T3 Code.
---

# T3 Code Atelier

This checkout is T3 Code Atelier, a personal fork of T3 Code. [ATELIER.md](../../../ATELIER.md)
describes it. Installed builds are named `T3 Code (Atelier)` and are versioned
`<upstream version>+atelier.<N>`:

- The upstream version comes from `apps/desktop/package.json`. Never edit it.
- `N` is the build number that `scripts/atelier-build-number.sh` computes from the git history of
  the built commit. Nobody sets it: every merge that changes the app or its server raises it.
  Print it with `sh scripts/atelier-build-number.sh`.

Pick the workflow that matches the request. Ask the user when the request is ambiguous rather than
guessing.

## Start a feature

Use when the user begins work on a new fork feature or a follow-up to one. "Working on the fork"
in `ATELIER.md` describes the path.

1. Find the feature's issue in `aslastin/t3code-atelier`. If there is none, draft one with the
   fields of `.github/ISSUE_TEMPLATE/atelier-feature.yml`, show it to the user, and file it after
   they confirm. Discussions are for open-ended ideas, not for agreed work.

   Every issue you draft for this repository, for a feature or not, names the priority label you
   propose (`priority: high`, `priority: medium` or `priority: low`) and one line of why, so the
   user confirms it with the text. An issue that only tracks a plan gets `epic` instead. "Working on
   the fork" in `ATELIER.md` defines the levels.

2. Branch `atelier/<short-name>` from a fresh `origin/main`.
3. Open the pull request against `aslastin/t3code-atelier` `main`, never upstream: pass
   `-R aslastin/t3code-atelier --base main` to `gh pr create`. Title it `feat(atelier): …`, put
   `Closes #N` in the body, and label it `atelier-feature`.
4. If adding a label fails for lack of permission, ask the user to add it.
5. Once a pull request that changes the app or its server is on `main`, offer "Update after a
   merge".

## Finish a feature

Use when the user says a fork feature is done or ready, or asks to land it.

1. Confirm which branch holds the feature and which branch the fork builds from (normally `main`).
   If either is unclear, or it is unclear whether the work is a finished feature, ask.
2. Land the feature's pull request on GitHub with a merge commit or a squash, never by
   fast-forwarding `main` to the branch: a branch that merged `main` would become `main`'s
   first-parent line and lower `N`. Stop and show the user any conflicts.
3. Add the feature to the numbered list in "Differences from upstream" in `ATELIER.md`, using the
   list's next number and one line describing what it does for the user. A sync preview checks features
   by running the test files the fork changed, so if the feature has no tests, say so and offer to
   add them.
4. Run `vp run check:changed`, then commit it as
   `chore(atelier): feature <list number>: <short name>`.

A feature gets one entry in the list, however many commits it took. Its follow-ups extend that
entry instead of adding one. Once this commit is on `main`, continue with "Update after a merge".

## Update after a merge

Use after a pull request lands on `main`, when the user asks what to do next or to update the app.
The installed app, its release, and the server on SSH hosts must all come from one `main` commit.

1. If the merged pull request finished a feature's work, do "Finish a feature" first and wait for
   that pull request to land. It changes only `ATELIER.md`, so `N` stays, but a merge while the
   release builds makes the workflow refuse to publish.
2. In the checkout the user builds from: `git switch main && git pull`, with a clean tree.
3. Run "Publish CLI archives". If the version already has a release, skip to the next step. Wait
   for the run to finish before building; tell the user if it fails.
4. Run "Build and install the app" from that same commit, and check that the version it prints is
   the release's.
5. Tell the user that SSH environments pick up the new server on their next connect.

A merge that changes only docs, CI, or agent skills keeps `N`: a rebuild after it uses the existing
release, and step 3 finds nothing to publish.

## Build and install the app

Use when the user asks to build, rebuild, install, or update the installed app.

1. Prerequisites: `vp` (Vite+, in `~/.local/share/vite-plus/bin` if not on `PATH`), Xcode Command
   Line Tools (`xcode-select -p`), and Rust (`rustc --version`). If one is missing, tell the user
   how to install it and stop.
2. Check that the version you will build has a release:
   `gh release view "v<version>" -R aslastin/t3code-atelier`. If it has none, say that SSH
   environments of this build work once it is published, and offer to publish when the build
   commit is the tip of `origin/main`.
3. Build from `main`. The build refuses any commit that is not on `origin/main`'s first-parent
   line, and a dirty tree, because such a build could share its version with a later `main` build.
   To try a branch, point the user to "Development mode" in `ATELIER.md` instead. On `main`:

   ```sh
   vp i
   vp run dist:atelier:dmg
   ```

   It prints `[atelier-dmg] building T3 Code (Atelier) <version>`, and the desktop build lists the
   artifacts at the end. electron-builder drops `+atelier.<N>` from file names, so the DMG is
   `release/T3-Code-<upstream version>-<arch>.dmg` and each build overwrites the previous one.
   Pass extra flags such as `--arch x64` after the command.

4. Before replacing the installed app, check whether it is running with
   `lsappinfo info -only pid io.github.aslastin.t3code-atelier`: it prints `"pid"=<n>` only while
   the app runs. If it is running, ask the user to quit it with Cmd+Q and wait for their
   confirmation. Never quit or kill it yourself.
5. Install the DMG you just built:

   ```sh
   dmg="release/T3-Code-<upstream version>-<arch>.dmg"
   mnt="$(mktemp -d)"
   hdiutil attach -nobrowse -readonly -mountpoint "$mnt" "$dmg"
   rm -rf "/Applications/T3 Code (Atelier).app"
   ditto "$mnt/T3 Code (Atelier).app" "/Applications/T3 Code (Atelier).app"
   hdiutil detach "$mnt"
   killall Dock
   ```

   Only ever replace `T3 Code (Atelier).app`. The official `T3 Code (Beta).app` must stay
   untouched. The Dock restart is needed because a pinned icon still points at the deleted bundle,
   so it would never show the new app as running.

6. Verify the installed version and report it to the user. `Info.plist` and Finder show only the
   upstream version; the app itself, its About panel, and version checks use the full one. Read it
   from the app bundle, running from `scripts/`, which has `@electron/asar`:

   ```sh
   node -e 'const asar = require("@electron/asar"); console.log(JSON.parse(asar.extractFile(process.argv[1], "package.json")).version)' "/Applications/T3 Code (Atelier).app/Contents/Resources/app.asar"
   ```

   Also confirm `plutil -extract CFBundleIdentifier raw "/Applications/T3 Code (Atelier).app/Contents/Info.plist"`
   prints `io.github.aslastin.t3code-atelier`.

User data lives in `~/.t3-atelier` and `~/Library/Application Support/t3code-atelier`, outside the
app, so replacing the app keeps it. A new build may migrate the database forward, so before an
update that includes upstream changes, offer to back up `~/.t3-atelier` while the app is closed.
Never delete or edit that data, and never touch the official app's `~/.t3`.

## Preview a sync

Use when the user asks whether syncing with upstream is safe, and always as the first part of a
sync. It changes nothing: no worktree, no branch, no build branch.

1. Make sure the remote exists: `git remote get-url upstream` should be
   `https://github.com/pingdotgg/t3code.git`. Add it if missing. Then
   `git fetch --multiple upstream origin`.
2. Survey what is coming. Work out the fork's files from git instead of trusting a list, because
   fork features also edit upstream files. Compare against `origin/main`, the line the sync merges
   into, and say in the report when the build checkout's `main` differs from it:

   ```sh
   base="$(git merge-base origin/main upstream/main)"
   git log --oneline origin/main..upstream/main          # incoming commits; none means stop here
   git diff --name-only --no-renames "$base" origin/main | sort > /tmp/atelier-fork-files
   git diff --name-only --no-renames "$base" upstream/main | sort > /tmp/atelier-upstream-files
   comm -12 /tmp/atelier-fork-files /tmp/atelier-upstream-files   # files both sides changed
   git merge-tree --write-tree --name-only --no-messages origin/main upstream/main   # conflicts
   ```

   `merge-tree` prints a tree id, then one line per file the merge would conflict on. For each
   file both sides changed, note the upstream commits that touched it
   (`git log --oneline "$base"..upstream/main -- <file>`). The conflicts need a decision; the
   other shared files merge cleanly but can still break a fork feature.

3. Scan upstream for changes that could silently undo the fork's identity. Upstream code that
   introduces a data path, profile name, or bundle id without going through the code the fork
   patched would make the Atelier app read or write the official app's data in `~/.t3`:

   ```sh
   git diff --no-renames "$base" upstream/main -- apps packages scripts ':!*.test.*' \
     | grep -nE '^\+.*(com\.t3tools\.t3code|T3 Code \(Beta\)|t3code-v2|\.t3["/]|assets/prod)'
   ```

   Read each hit and decide whether it bypasses the fork's changes. Hits inside the fork's own
   files are expected.

4. Report to the user, starting with what the sync brings: from the incoming commit titles, the new
   features and the fixes for bugs the user could hit, each in one plain line, grouped by area. Skip
   internal refactors, CI, and tests, and say so plainly when nothing notable arrives. Then: how
   many upstream commits arrive, the conflicts with the upstream commits behind each, the identity
   scan hits that need attention, and the open `upstream-candidate` issues the incoming commits
   appear to fix, so the user can label them `upstream-merged` and the sync can drop the fork's
   copy. A scheduled run goes straight on to "Sync with upstream" and reports once, at its end.

## Sync with upstream

Use when the user asks to update the fork from upstream T3 Code, and in the weekly scheduled run
right after "Preview a sync". The sync merges upstream into the fork's `main`, so the fork's own
commits are never replayed and each upstream change is resolved once.

A scheduled run has nobody to answer it. It goes as far as step 6 and stops at the report: never
push, tag, open issues, or disable workflows there, and leave the worktree for the user.

1. Run "Preview a sync" first. Interactively, show its report and continue only after the user
   confirms.
2. Merge in a separate worktree next to this checkout. Remove a `../t3code-atelier-sync` worktree
   or `atelier/sync-*` branch an earlier sync left only after checking with the user that nothing
   in it is still needed; in a scheduled run, stop and report it instead. Pin the upstream commit,
   so the report names exactly what was merged:

   ```sh
   up="$(git rev-parse upstream/main)"
   git worktree add -b "atelier/sync-$(date +%Y-%m-%d)" ../t3code-atelier-sync origin/main
   cd ../t3code-atelier-sync
   git merge --no-ff "$up" -m "chore(atelier): merge upstream T3 Code $(git rev-parse --short=10 "$up")"
   ```

   The branch must start at `origin/main` and the merge must run on it: the merge's first parent is
   then the fork's `main`, which `N` and the release workflow count along.

3. Resolve conflicts by the rules in "Resolving sync conflicts" below, keeping a journal outside
   the repository (`../atelier-sync-<date>/journal.md`): per conflicted file, what upstream
   wanted, what the fork wanted, and the decision. When a rule says to stop, stop: leave the merge
   unfinished in the worktree and put the question in the report. Once everything is resolved,
   `git diff --check`, `git add`, and `git commit --no-edit`.
4. Check the result in the worktree:

   ```sh
   vp i
   vp run check:changed origin/main
   vp test run $(git diff --name-only --diff-filter=d "$up" HEAD -- '*.test.*')   # fork's tests
   ```

   `check:changed origin/main` checks what upstream changed; the last line runs the tests the fork
   added or changed, which tell you that each fork feature still works on the new upstream code.
   Fix failures the merge caused in separate commits on the sync branch (`fix(atelier): …`). A test
   that fails the same way on a clean checkout of `$up` is the environment's, not the sync's; say
   which.

5. When the merge had conflicts in fork code, offer the user a review of the resolutions by another
   model before the push. `git show --remerge-diff <merge>` shows exactly how each conflict was
   resolved; give the reviewer that and the journal.
6. Report, in this order: the preview report, the merged upstream commit, each conflict and its
   decision, the fixes, the check results with the output of anything that failed, fork features
   without tests (unverified), and the questions a rule stopped on. Ask for the user's OK to push.
7. After the OK, make sure `origin/main` has not moved: `git fetch origin` and
   `git merge-base --is-ancestor origin/main HEAD`. If it moved, merge the sync branch into a fresh
   branch from the new `origin/main`, check it again, and push that one instead:
   `git switch -c atelier/sync-<date>-2 origin/main && git merge --no-ff atelier/sync-<date>`.
8. Keep a way back, then push the merge onto `main` as a fast-forward:

   ```sh
   git tag "atelier/pre-sync-$(date +%Y-%m-%d)" origin/main
   git push origin HEAD:main "atelier/pre-sync-$(date +%Y-%m-%d)"
   ```

   This push goes past the rule that `main` takes changes only through pull requests, which the
   repository's admin role may do. Never land a sync through a pull request: the repository allows
   only squash and rebase, and either one would flatten upstream's history into the fork's and
   break the next merge.

9. Update the build checkout and clean up:

   ```sh
   cd <the build checkout>
   git switch main && git merge --ff-only origin/main && vp i
   git worktree remove ../t3code-atelier-sync
   git branch -D atelier/sync-<date>
   ```

   To undo the sync, push `atelier/pre-sync-<date>` back onto `main` with a force push, after asking
   the user. Never `git revert` the merge: a later merge would then skip everything it brought.

10. List the fork's workflows with `gh workflow list -R aslastin/t3code-atelier --all`. Any active
    one other than "Atelier release" came from upstream. Name each to the user, with whether it
    can run in the fork (no `github.repository == 'pingdotgg/t3code'` guard), and disable it after
    they agree (`gh workflow disable <name> -R aslastin/t3code-atelier`).
11. Offer steps 3 and 4 of "Update after a merge": publish CLI archives, then build and install the
    app from the synced `main`.

## Resolving sync conflicts

Read `AGENTS.md` and `ATELIER.md` first. Before resolving a file, read the upstream commits that
changed it (`git log --oneline "$base".."$up" -- <file>`) and the fork commits that did
(`git log --oneline --first-parent "$base"..origin/main -- <file>`, then the pull request behind
each).

1. Identity (`T3 Code (Atelier)`, `io.github.aslastin.t3code-atelier`, `~/.t3-atelier`, the
   `t3code-atelier` profile, `assets/atelier`, the Atelier stage): the fork always wins, applied on
   upstream's new structure.
2. Everywhere else, take upstream's structure and apply the fork's intent on top. Never revert an
   upstream fix or feature to make a fork change apply. Follow upstream's renames and fix the
   fork's references to them.
3. Behavior that the fork adds only for VCS or host plugins stays scoped to plugin checkouts and
   targets: built-in Git and hosts keep upstream's sequencing, errors, ordering, and cleanup.
   Never drop a fork data-safety rule (never deleting non-empty foreign content, keeping checkouts
   with unpushed work or the only copy of a snapshot, failing closed on read errors) when combining
   it with upstream logic: keep both.
4. When upstream deletes or moves a test file the fork changed, keep only the fork's cases, in a
   fork-owned `atelier*.test.ts` file.
5. Fork tables are `atelier_*` and stay outside the numbered `Migrations.ts`; the web cache stays in
   its own IndexedDB `t3code-atelier:client-cache`.
6. User-facing text the fork adds ships in every locale upstream has, including ones upstream just
   added (`vp run i18n:generate`, translate, `vp run i18n:check`).
   Upstream's catalogs (`translations/<locale>.json`) never conflict: the fork does not edit them, so take upstream's version.
   The fork's strings are in `translations/atelier/<locale>.json`, and `vp run i18n:generate` in `apps/web` and `apps/mobile` splits them again after the merge.
   A locale upstream just added also needs a line in the two mobile `atelierTranslations.ts` tables.
7. Wire-format renames need no backward compatibility: no old-version clients exist.
8. When upstream adds a new surface where a fork feature plainly belongs (a reworked view, a new
   shared model, a new code path for the same operation), wire the feature into it if its intent
   clearly covers it.
9. Stop and ask when the intent is unclear, or when keeping a fork feature would change what the
   user sees or which behavior wins. Don't guess.

Fork code in its own modules, behind a one-line hook in upstream files, rarely conflicts. When a
resolution has to rewrite the same fork change in an upstream file again, mention it in the report
as a candidate to move out.

## Publish CLI archives

Use when the user asks to publish a release, or after a version change as offered above. SSH
environments of an installed build download the archive of its exact version, so the release must
match what the user builds. "SSH environments" in `ATELIER.md` describes it.

1. The workflow builds the tip of `origin/main`. `git fetch origin` and make sure the commit the
   user builds or built the app from is exactly that tip; if `main` moved, say so and offer to build
   the app from the new tip. Print the version it yields:
   `<apps/desktop/package.json version>+atelier.<output of sh scripts/atelier-build-number.sh>`.
   If that version already has a release, nothing the app ships changed since it; say so and stop.
2. Ask before running it, since it publishes, and pass that commit's full SHA:
   `gh workflow run atelier-release.yml -R aslastin/t3code-atelier --ref main -f sha=<sha>`.
   The workflow refuses to publish when `main` is no longer at it.
3. Report the run's link. The workflow fails if that version already has a release; never delete a
   published release to rerun it without asking.

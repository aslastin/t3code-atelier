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
sync. It never touches the build branch.

A scheduled run has nobody to answer it. There, preview `origin/main` wherever the steps say
`main`, because the build checkout may not have pulled yet, and say in the report when the two
differ. Stop at the report: never sync, tag, push, or open issues. Finish with step 7.

1. Make sure the remote exists: `git remote get-url upstream` should be
   `https://github.com/pingdotgg/t3code.git`. Add it if missing. Then
   `git fetch --multiple upstream origin`.
2. Survey what is coming. Work out the fork's files from git instead of trusting a list, because
   fork features also edit upstream files:

   ```sh
   base="$(git merge-base main upstream/main)"
   git log --oneline main..upstream/main                 # incoming commits; none means stop here
   git diff --name-only --no-renames "$base" main | sort > /tmp/atelier-fork-files
   git diff --name-only --no-renames "$base" upstream/main | sort > /tmp/atelier-upstream-files
   comm -12 /tmp/atelier-fork-files /tmp/atelier-upstream-files   # files both sides changed
   ```

   For each file both sides changed, note the upstream commits that touched it
   (`git log --oneline "$base"..upstream/main -- <file>`). These are the likely conflicts and the
   places where a clean rebase can still break a fork feature.

3. Scan upstream for changes that could silently undo the fork's identity. Upstream code that
   introduces a data path, profile name, or bundle id without going through the code the fork
   patched would make the Atelier app read or write the official app's data in `~/.t3`:

   ```sh
   git diff --no-renames "$base" upstream/main -- apps packages scripts ':!*.test.*' \
     | grep -nE '^\+.*(com\.t3tools\.t3code|T3 Code \(Beta\)|t3code-v2|\.t3["/]|assets/prod)'
   ```

   Read each hit and decide whether it bypasses the fork's changes. Hits inside the fork's own
   files are expected.

4. Trial the rebase in a separate worktree next to this checkout, on a throwaway branch. Remove
   a `../t3code-atelier-sync` worktree or an `atelier/sync-preview` branch an earlier preview left
   first:

   ```sh
   git rev-parse main            # include this commit in the report
   git worktree add -b atelier/sync-preview ../t3code-atelier-sync main
   cd ../t3code-atelier-sync
   git rebase upstream/main
   ```

   If it stops on conflicts, record each conflicted file with both sides, run
   `git rebase --abort`, and skip to the report. Never resolve fork-specific code on your own.

5. If the rebase applied, check it in that worktree:

   ```sh
   vp i
   vp run check:changed main
   vp test run $(git diff --name-only --diff-filter=d upstream/main HEAD -- '*.test.*')   # fork's tests
   ```

6. Report to the user, starting with what the sync brings: from the incoming commit titles, the new
   features and the fixes for bugs the user could hit, each in one plain line, grouped by area. Skip
   internal refactors, CI, and tests, and say so plainly when nothing notable arrives. Then: how
   many upstream commits arrive, the files both sides changed, any conflicts, the identity scan hits
   that need attention, and the check results with the output of anything that failed. Name fork
   features without tests as unverified. List open `upstream-candidate` issues the incoming commits
   appear to fix, so the user can label them `upstream-merged` and drop the fork's copy in the sync.
   End with a recommendation that weighs what the sync brings against its risk: sync now, sync
   after resolving the listed conflicts together, or wait.
7. If the user does not go on to sync, remove the worktree and branch:
   `git worktree remove ../t3code-atelier-sync && git branch -D atelier/sync-preview`.

## Sync with upstream

Use when the user asks to update the fork from upstream T3 Code.

1. Run "Preview a sync" first and show the report. Continue only after the user confirms, and
   only if the preview rebase applied and its checks passed or the user accepted the failures.
2. Make sure the build branch is clean and `git rev-parse main` still prints the commit the
   preview started from. If it moved, preview again.
3. Keep a way back, then move the build branch onto the checked result:

   ```sh
   git tag "atelier/pre-sync-$(date +%Y-%m-%d)" main
   git switch main
   git reset --hard atelier/sync-preview
   git worktree remove ../t3code-atelier-sync
   git branch -D atelier/sync-preview
   vp i
   ```

   To undo the sync, `git reset --hard atelier/pre-sync-<date>` on the build branch.

4. Pushing a rebased branch needs a force push; ask the user before pushing anything, including
   the tag.
5. After the push, list the fork's workflows with
   `gh workflow list -R aslastin/t3code-atelier --all`. Any active one other than "Atelier release"
   came from upstream; ask the user to disable it (`gh workflow disable <id>`) before it runs.
6. Offer steps 3 and 4 of "Update after a merge": publish CLI archives, then build and install the
   app from the synced `main`.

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

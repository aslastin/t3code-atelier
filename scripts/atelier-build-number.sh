#!/bin/sh
# Atelier: prints N for `<upstream version>+atelier.<N>`; see "Rebuild and update" in ATELIER.md.
# N counts the first-parent commits that changed what the app or its server ships, so two builds
# never share a version. Docs, CI and agent skills alone leave it.
# --from-main also refuses a commit off main's first-parent line or a dirty tree: such a build
# could share its N with a later main build, and its SSH environments would get that server.
set -eu
cd "$(git rev-parse --show-toplevel)"
if [ "$(git rev-parse --is-shallow-repository)" = "true" ]; then
  echo "The build number needs the full history; this checkout is shallow." >&2
  exit 1
fi
if [ "${1:-}" = "--from-main" ]; then
  git fetch --quiet origin main
  head="$(git rev-parse HEAD)"
  if ! git rev-list --first-parent origin/main | grep -qx "$head"; then
    echo "HEAD $head is not a commit of origin/main. Build the app from main." >&2
    exit 1
  fi
  if [ -n "$(git status --porcelain)" ]; then
    echo "The working tree has changes that main does not. Commit or drop them first." >&2
    exit 1
  fi
fi
git rev-list --count --first-parent HEAD -- . \
  ':(exclude)docs' ':(exclude).github' ':(exclude).agents' ':(exclude,glob)*.md'

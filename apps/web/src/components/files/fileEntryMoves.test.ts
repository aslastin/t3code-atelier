import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { selectThreadRightPanelState, useRightPanelStore } from "~/rightPanelStore";

import { recordFileEntryMove, watchFileEntryMoves } from "./fileEntryMoves";

const env = EnvironmentId.make("env-1");
const acting = scopeThreadRef(env, ThreadId.make("acting"));
const other = scopeThreadRef(env, ThreadId.make("other"));
const worktree = scopeThreadRef(env, ThreadId.make("worktree"));
const tabs = (ref: typeof acting) =>
  selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, ref).surfaces.map(
    (surface) => surface.id,
  );

it("moves another thread's tabs on the same workspace while it is shown", () => {
  const store = useRightPanelStore.getState();
  for (const ref of [acting, other, worktree]) {
    store.openFile(ref, "docs/guide.md");
    store.openFile(ref, "notes.md");
    store.openFile(ref, "todo.md");
  }

  recordFileEntryMove(acting, env, "/repo", "docs", "manual");
  recordFileEntryMove(acting, env, "/repo", "notes.md", null);
  expect(tabs(acting)).toEqual(["file:manual/guide.md", "file:todo.md"]);
  expect(tabs(other)).toEqual(["file:docs/guide.md", "file:notes.md", "file:todo.md"]);

  const stop = watchFileEntryMoves(other, env, "/repo");
  expect(tabs(other)).toEqual(["file:manual/guide.md", "file:todo.md"]);
  // A move that lands while it is shown follows at once.
  recordFileEntryMove(acting, env, "/repo", "todo.md", "done.md");
  expect(tabs(other)).toEqual(["file:manual/guide.md", "file:done.md"]);
  stop();
  // Followed once: a tab opened at an old path afterwards stays.
  store.openFile(other, "notes.md");
  watchFileEntryMoves(other, env, "/repo")();
  expect(tabs(other)).toEqual(["file:manual/guide.md", "file:done.md", "file:notes.md"]);

  watchFileEntryMoves(worktree, env, "/repo-worktree")();
  expect(tabs(worktree)).toEqual(["file:docs/guide.md", "file:notes.md", "file:todo.md"]);
});

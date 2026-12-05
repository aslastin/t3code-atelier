import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import type { VcsStatusResult } from "@t3tools/contracts";

/** A mark from `markStatusRequest`: a status read that started after it may serve the call. */
export interface PluginStatusRequest {
  readonly requestedAt?: number | undefined;
}

// Folders polled once each over a long run stay bounded; a dropped one only reads again.
const MAX_FOLDERS = 256;

interface Folder<E> {
  readonly root: string;
  /** When a fetch in the checkout last ended: no read that started before it serves anyone. */
  fetchedAt: number;
  /** The last read, kept only when it succeeded. */
  last: { readonly startedAt: number; readonly status: VcsStatusResult } | null;
  running: {
    readonly startedAt: number;
    readonly done: Deferred.Deferred<VcsStatusResult, E>;
  } | null;
  /** The read after the running one, shared by every request it could not serve. */
  next: {
    readonly done: Deferred.Deferred<VcsStatusResult, E>;
    run: Effect.Effect<VcsStatusResult, E>;
  } | null;
}

/**
 * Atelier fork: a VCS plugin's `status` runs one at a time per folder, and a read serves a request
 * when it started after both the request's mark and the checkout's last fetch. A refresh marks
 * itself once, so its remote part, divergence recheck and Changes totals reuse its local read.
 */
export const makePluginStatusReads = Effect.fn("makePluginStatusReads")(function* <E>() {
  const scope = yield* Effect.scope;
  const folders = new Map<string, Folder<E>>();
  let seq = 0;

  const remember = (key: string, root: string) => {
    const folder = folders.get(key) ?? {
      root,
      fetchedAt: 0,
      last: null,
      running: null,
      next: null,
    };
    folders.delete(key);
    folders.set(key, folder);
    for (const [other, entry] of folders) {
      if (folders.size <= MAX_FOLDERS) break;
      if (entry.running === null && other !== key) folders.delete(other);
    }
    return folder;
  };

  /** Marks the read running at once, so no call that comes before the fork starts another. */
  const start = (
    folder: Folder<E>,
    done: Deferred.Deferred<VcsStatusResult, E>,
    run: Effect.Effect<VcsStatusResult, E>,
  ): Effect.Effect<void> => {
    const startedAt = ++seq;
    folder.running = { startedAt, done };
    return run.pipe(
      Effect.onExit((exit) =>
        Effect.suspend(() => {
          folder.last = Exit.isSuccess(exit) ? { startedAt, status: exit.value } : null;
          folder.running = null;
          const next = folder.next;
          folder.next = null;
          // Interrupted only when the scope closes, where a follow-up could not run either.
          const follow =
            next === null
              ? Effect.void
              : Exit.hasInterrupts(exit)
                ? Effect.sync(() => Deferred.doneUnsafe(next.done, exit))
                : start(folder, next.done, next.run);
          // Waiters may resume inside this call, so the follow-up is marked running before them.
          Deferred.doneUnsafe(done, exit);
          return follow;
        }),
      ),
      Effect.forkIn(scope),
      Effect.asVoid,
    );
  };

  return {
    markStatusRequest: Effect.sync(() => seq),
    fetched: (root: string) =>
      Effect.sync(() => {
        const at = ++seq;
        for (const folder of folders.values()) if (folder.root === root) folder.fetchedAt = at;
      }),
    /**
     * `run` reads the status; without a mark, only a read that starts after this call serves it.
     * `fresh` tells a read that started after this call from one reused under the mark.
     */
    read: (
      root: string,
      /** The folder's key within the checkout. */
      folder: string,
      requestedAt: number | undefined,
      run: Effect.Effect<VcsStatusResult, E>,
    ): Effect.Effect<{ readonly status: VcsStatusResult; readonly fresh: boolean }, E> =>
      Effect.flatten(
        // Uninterruptible: a read marked as running must get forked, or its waiters hang.
        Effect.uninterruptible(
          Effect.suspend(() => {
            const after = requestedAt ?? seq;
            const entry = remember(`${root}\0${folder}`, root);
            const serves = (startedAt: number) => startedAt > after && startedAt > entry.fetchedAt;
            const reused = (status: Effect.Effect<VcsStatusResult, E>) =>
              Effect.succeed(Effect.map(status, (value) => ({ status: value, fresh: false })));
            const fresh = (done: Deferred.Deferred<VcsStatusResult, E>) =>
              Effect.map(Deferred.await(done), (status) => ({ status, fresh: true }));
            if (entry.last !== null && serves(entry.last.startedAt))
              return reused(Effect.succeed(entry.last.status));
            if (entry.running !== null && serves(entry.running.startedAt))
              return reused(Deferred.await(entry.running.done));
            if (entry.running !== null) {
              if (entry.next === null) entry.next = { done: Deferred.makeUnsafe(), run };
              else entry.next.run = run;
              return Effect.succeed(fresh(entry.next.done));
            }
            const done = Deferred.makeUnsafe<VcsStatusResult, E>();
            return start(entry, done, run).pipe(Effect.as(fresh(done)));
          }),
        ),
      ),
  };
});

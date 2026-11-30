import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { AuthFilesystemWriteScope, type EnvironmentId } from "@t3tools/contracts";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { msg } from "gt-react";
import { useEffect } from "react";

import { toastManager } from "~/components/ui/toast";
import { m } from "~/i18n/messages";

import { appAtomRegistry } from "~/rpc/atomRegistry";
import { projectEnvironment } from "~/state/projects";
import { environmentSession, readEnvironmentScope, sessionHasScope } from "~/state/session";

import { FileSaveCoordinator } from "./fileSaveCoordinator";
import {
  confirmProjectFileQueryData,
  getUnsavedProjectFileQueryData,
} from "./projectFilesQueryState";

export interface FileSaveTarget {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly relativePath: string;
}

export type FilePendingListener = (relativePath: string, pending: boolean) => void;

export interface FileSaveSessionDeps {
  readonly debounceMs: number;
  readonly canPersist: (target: FileSaveTarget) => boolean;
  /** Calls `onWritable` each time the target environment regains write access. */
  readonly subscribeWritable: (target: FileSaveTarget, onWritable: () => void) => () => void;
  readonly persist: (
    target: FileSaveTarget,
    contents: string,
  ) => Promise<AtomCommandResult<unknown, unknown>>;
  readonly confirm: (target: FileSaveTarget, contents: string) => boolean;
  /**
   * Shows a failed write until the user or a timeout dismisses it, then calls `onDismissed`.
   * Returns a function that dismisses it early.
   */
  readonly reportFailure: (
    target: FileSaveTarget,
    result: AtomCommandResult<unknown, unknown>,
    onDismissed: () => void,
  ) => () => void;
  readonly readUnsaved: (target: FileSaveTarget) => string | null;
}

interface FileSaveSession {
  readonly target: FileSaveTarget;
  readonly coordinator: FileSaveCoordinator;
  /** Lease count per listener; surfaces may share one listener. */
  readonly listeners: Map<FilePendingListener, number>;
  readonly unsubscribeWritable: () => void;
  leases: number;
  /** The last release flushed, and the session stays open until that settles. */
  flushingOnRelease: boolean;
}

/**
 * One save session, so one ordered write queue, per file. A released session
 * stays open until its flush settles, so a surface rejoining meanwhile reuses
 * it instead of racing the flush. A session that cannot write closes at once,
 * and the next one, or regained write access, resumes the unsaved draft.
 */
export function createFileSaveSessions(deps: FileSaveSessionDeps) {
  const sessions = new Map<string, FileSaveSession>();
  /** Dismisses each file's visible failure; it outlives the session that reported it. */
  const visibleFailures = new Map<string, () => void>();
  // Atelier fork: paths a Files panel action is moving or deleting, which nothing may write.
  const holds = new Set<(target: FileSaveTarget) => boolean>();
  const held = (target: FileSaveTarget) => [...holds].some((matches) => matches(target));
  const matching = (matches: (target: FileSaveTarget) => boolean) =>
    [...sessions].filter(([, session]) => matches(session.target));

  const recover = (target: FileSaveTarget, coordinator: FileSaveCoordinator) => {
    if (!deps.canPersist(target) || held(target)) return;
    const unsaved = deps.readUnsaved(target);
    if (unsaved !== null) coordinator.change(unsaved);
  };

  const create = (key: string, target: FileSaveTarget): FileSaveSession => {
    const listeners = new Map<FilePendingListener, number>();
    const coordinator: FileSaveCoordinator = new FileSaveCoordinator({
      debounceMs: deps.debounceMs,
      canPersist: () => deps.canPersist(target) && !held(target),
      // The last surface's listeners outlive it: a flush that settles after
      // the session is released still has to clear the pending marker.
      onPendingChange: (pending) => {
        for (const listener of listeners.keys()) listener(target.relativePath, pending);
      },
      persist: (contents) => deps.persist(target, contents),
      // A successful write means the file saves again, so an earlier failure is outdated.
      onConfirmed: (contents) => {
        const dismissFailure = visibleFailures.get(key);
        visibleFailures.delete(key);
        dismissFailure?.();
        return deps.confirm(target, contents);
      },
      // One visible error per file: a draft that keeps failing while the user types does not stack errors.
      onFailed: (result) => {
        if (visibleFailures.has(key)) return;
        const dismiss = deps.reportFailure(target, result, () => {
          if (visibleFailures.get(key) === dismiss) visibleFailures.delete(key);
        });
        visibleFailures.set(key, dismiss);
      },
      onSettled: () => {
        if (!session.flushingOnRelease) return;
        session.flushingOnRelease = false;
        if (session.leases === 0) {
          if (sessions.get(key) === session) sessions.delete(key);
          session.unsubscribeWritable();
        } else if (coordinator.unconfirmedContents !== null) {
          // A surface rejoined while the release flush failed; retry it once.
          recover(target, coordinator);
        }
      },
    });
    const unsubscribeWritable = deps.subscribeWritable(target, () => recover(target, coordinator));
    const session: FileSaveSession = {
      target,
      coordinator,
      listeners,
      unsubscribeWritable,
      leases: 0,
      flushingOnRelease: false,
    };
    return session;
  };

  const acquire = (target: FileSaveTarget, onPendingChange: FilePendingListener): (() => void) => {
    const key = fileSaveKey(target);
    const existing = sessions.get(key);
    const session = existing ?? create(key, target);
    sessions.set(key, session);
    session.leases += 1;
    session.listeners.set(onPendingChange, (session.listeners.get(onPendingChange) ?? 0) + 1);
    if (!existing) recover(target, session.coordinator);
    else if (session.coordinator.unconfirmedContents !== null) {
      onPendingChange(target.relativePath, true);
    }

    let released = false;
    return () => {
      if (released) return;
      released = true;
      session.leases -= 1;
      if (session.leases > 0) {
        const count = (session.listeners.get(onPendingChange) ?? 1) - 1;
        if (count > 0) session.listeners.set(onPendingChange, count);
        else session.listeners.delete(onPendingChange);
        return;
      }
      session.flushingOnRelease = true;
      session.coordinator.flush();
    };
  };

  return {
    /** Holds the file's session open until the returned release runs. */
    acquire,
    /**
     * Stops writes to matching files until the returned release runs, then waits for any write
     * already on its way. With `flush`, pending drafts start writing first. Releasing resumes
     * their unsaved drafts.
     */
    async hold(
      matches: (target: FileSaveTarget) => boolean,
      options: { readonly flush?: boolean } = {},
    ): Promise<() => void> {
      // An edit typed while a write was on its way waits behind it, so flush until none is left.
      for (let pass = 0; options.flush && pass < 3; pass += 1) {
        const pending = matching(matches).filter(
          ([, session]) =>
            session.coordinator.isSaving || session.coordinator.unconfirmedContents !== null,
        );
        if (pending.length === 0) break;
        for (const [, session] of pending) session.coordinator.flush();
        await Promise.all(pending.map(([, session]) => session.coordinator.idle()));
      }
      holds.add(matches);
      await Promise.all(matching(matches).map(([, session]) => session.coordinator.idle()));
      let released = false;
      return () => {
        if (released) return;
        released = true;
        holds.delete(matches);
        for (const [, session] of matching(matches)) recover(session.target, session.coordinator);
      };
    },
    /** Files an editor holds open, so a failed action can check each one is still there. */
    openTargets(matches: (target: FileSaveTarget) => boolean): FileSaveTarget[] {
      return matching(matches).map(([, session]) => session.target);
    },
    /** Drops matching sessions and their drafts; editors still showing them can no longer write. */
    discard(matches: (target: FileSaveTarget) => boolean): void {
      for (const [key, session] of matching(matches)) {
        sessions.delete(key);
        session.coordinator.discard();
        session.unsubscribeWritable();
      }
    },
    /** Edits for a file nobody holds open are dropped, so retired editors stay inert. */
    change(target: FileSaveTarget, contents: string): void {
      const session = sessions.get(fileSaveKey(target));
      if (session && session.leases > 0) session.coordinator.change(contents);
    },
  };
}

function fileSaveKey({ environmentId, cwd, relativePath }: FileSaveTarget): string {
  return `${environmentId}\u0000${cwd}\u0000${relativePath}`;
}

const fileSaveSessions = createFileSaveSessions({
  debounceMs: 500,
  canPersist: ({ environmentId }) => readEnvironmentScope(environmentId, AuthFilesystemWriteScope),
  subscribeWritable: ({ environmentId }, onWritable) => {
    let writable = readEnvironmentScope(environmentId, AuthFilesystemWriteScope);
    return appAtomRegistry.subscribe(
      environmentSession.sessionStateAtom(environmentId),
      (state) => {
        const next = sessionHasScope(state, AuthFilesystemWriteScope);
        if (next && !writable) onWritable();
        writable = next;
      },
    );
  },
  persist: ({ environmentId, cwd, relativePath }, contents) =>
    runAtomCommand(appAtomRegistry, projectEnvironment.writeFile, {
      environmentId,
      input: { cwd, relativePath, contents },
    }),
  confirm: ({ environmentId, cwd, relativePath }, contents) =>
    confirmProjectFileQueryData(environmentId, cwd, relativePath, contents),
  reportFailure: (_target, result, onDismissed) => {
    const reason =
      result._tag === "Failure" && !isAtomCommandInterrupted(result)
        ? thrownErrorMessage(squashAtomCommandFailure(result), m)
        : null;
    const toastId = toastManager.add({
      type: "error",
      title: m(msg("Could not save file")),
      description: reason ?? m(msg("Please try again.")),
      onRemove: onDismissed,
    });
    return () => toastManager.close(toastId);
  },
  readUnsaved: ({ environmentId, cwd, relativePath }) =>
    getUnsavedProjectFileQueryData(environmentId, cwd, relativePath)?.contents ?? null,
});

/** Holds the file's save session while the surface is mounted; the last surface to leave flushes. */
export function useFileSaveSession(
  { environmentId, cwd, relativePath }: FileSaveTarget,
  onPendingChange: FilePendingListener,
): void {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the lease is a mount-scoped external resource; React runs every unmount cleanup before mount setups, so a surface switch flushes before the next surface recovers.
  useEffect(
    () => fileSaveSessions.acquire({ environmentId, cwd, relativePath }, onPendingChange),
    [environmentId, cwd, relativePath, onPendingChange],
  );
}

export function changeFileSaveSession(target: FileSaveTarget, contents: string): void {
  fileSaveSessions.change(target, contents);
}

export const holdFileSaves = fileSaveSessions.hold;
export const discardFileSaves = fileSaveSessions.discard;
export const openFileSaveTargets = fileSaveSessions.openTargets;

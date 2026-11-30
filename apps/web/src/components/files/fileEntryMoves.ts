import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";

import { useRightPanelStore } from "~/rightPanelStore";

// Atelier fork: a file renamed or deleted from the Files panel moves or closes its tabs in every
// thread on that workspace. The thread that acted follows at once; another one when it is shown.

interface FileEntryMove {
  readonly workspace: string;
  readonly from: string;
  readonly to: string | null;
}

const moves: FileEntryMove[] = [];
// How many of `moves` each thread has followed.
const followed = new Map<string, number>();

const workspaceKey = (environmentId: EnvironmentId, cwd: string) =>
  JSON.stringify([environmentId, cwd]);

/** Moves or closes, with `to` null, the tabs of `ref`'s thread for moves it has not seen. */
export function followFileEntryMoves(
  ref: ScopedThreadRef,
  environmentId: EnvironmentId,
  cwd: string,
): void {
  const threadKey = scopedThreadKey(ref);
  const workspace = workspaceKey(environmentId, cwd);
  const store = useRightPanelStore.getState();
  for (const move of moves.slice(followed.get(threadKey) ?? 0))
    if (move.workspace === workspace) store.moveFileSurfaces(ref, move.from, move.to);
  followed.set(threadKey, moves.length);
}

/** Records a rename (or a deletion, with `to` null) and has the acting thread follow it. */
export function recordFileEntryMove(
  ref: ScopedThreadRef,
  environmentId: EnvironmentId,
  cwd: string,
  from: string,
  to: string | null,
): void {
  moves.push({ workspace: workspaceKey(environmentId, cwd), from, to });
  followFileEntryMoves(ref, environmentId, cwd);
}

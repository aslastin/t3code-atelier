import { useAtomValue } from "@effect/atom-react";
import { sourceControlClientsAtom } from "@t3tools/client-runtime/source-control-clients";
import type { EnvironmentId, ProjectHostSearchSource, ScopedThreadRef } from "@t3tools/contracts";

import type { HostFileSnippet } from "~/hostFileSurface";
import { ensureLocalApi } from "~/localApi";
import { useRightPanelStore } from "~/rightPanelStore";
import { filesystemEnvironment } from "~/state/filesystem";
import { useAtomQueryRunner } from "~/state/use-atom-query-runner";

import { joinHostPath } from "../files/filePath";
import { hostFileOpening } from "./hostSearch.logic";

/** Atelier fork: opens a host's hit beside `threadRef`: a read-only tab, or the host's own page. */
export function useHostFileOpener() {
  const clients = useAtomValue(sourceControlClientsAtom);
  return (
    threadRef: ScopedThreadRef,
    source: ProjectHostSearchSource,
    hit: { readonly path: string; readonly snippet?: HostFileSnippet },
  ) => {
    const opening = hostFileOpening(
      source,
      hit,
      (target) => clients.find(source.provider)?.fileUrl?.(target) ?? null,
    );
    if (opening.kind === "tab")
      useRightPanelStore.getState().openHostFile(threadRef, opening.target, opening.line);
    else if (opening.kind === "link")
      void ensureLocalApi()
        .shell.openExternal(opening.url)
        .catch(() => undefined);
  };
}

/**
 * Atelier fork: whether the working copy at `cwd` has the file a host suggested, or null when
 * the environment did not say. Asks about that one path, when it is chosen, and about no other.
 */
export function useWorkingCopyHasFile() {
  const getMetadata = useAtomQueryRunner(filesystemEnvironment.getMetadata, {
    reportFailure: false,
    refresh: true,
  });
  return async (environmentId: EnvironmentId, cwd: string, relativePath: string) => {
    const metadata = await getMetadata({
      environmentId,
      input: { paths: [joinHostPath(cwd, relativePath)] },
    });
    return metadata._tag === "Success" ? metadata.value.entries[0]?.kind === "file" : null;
  };
}

import { useAtomValue } from "@effect/atom-react";
import { sourceControlClientsAtom } from "@t3tools/client-runtime/source-control-clients";
import type { EnvironmentId, ScopedThreadRef } from "@t3tools/contracts";
import { T, useGT, Var } from "gt-react";
import { ExternalLinkIcon } from "lucide-react";

import { useRenderedAppearance } from "~/hooks/useTheme";
import { hostFileRepositoryPath, type HostFileSurface } from "~/hostFileSurface";
import { ensureLocalApi } from "~/localApi";
import { useRightPanelStore } from "~/rightPanelStore";
import { projectHostFile } from "~/state/projects";
import { useEnvironmentQuery } from "~/state/query";

import { projectFileCacheKey } from "../files/fileContentRevision";
import { useFileLineReveal } from "../files/FilePreviewPanel";
import {
  FILE_SURFACE_SUBHEADER_CLASS,
  FileSurfaceAction,
  FileSurfaceFailure,
  FileSurfaceLoading,
  FileSurfaceNotice,
} from "../files/fileSurfaceChrome";
import SourceFilePreview from "../files/ReadOnlySourcePreview";
import { HostPluginIcon } from "../HostPluginIcon";
import { HighlightedSearchLine } from "../search/HighlightedSearchLine";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";

/**
 * Atelier fork: a published file as a host plugin's index holds it. Read-only, and named by its
 * host, ref and revision, so it is not taken for the working copy's file of the same path.
 */
export default function HostFilePanel(props: {
  readonly environmentId: EnvironmentId;
  readonly cwd: string;
  readonly threadRef: ScopedThreadRef;
  readonly surface: HostFileSurface;
}) {
  const { surface } = props;
  const gt = useGT();
  const theme = useRenderedAppearance();
  const clients = useAtomValue(sourceControlClientsAtom);
  const host = clients.find(surface.provider);
  const hostLabel = host?.label ?? surface.provider;
  // Without a revision, a matched line shows as indexed until the reader asks for the file.
  const showsIndexedLine =
    surface.snippet !== undefined && surface.revision === undefined && surface.current !== true;
  const ref = surface.current === true ? surface.ref : (surface.revision ?? surface.ref);
  const reads = surface.readsFiles && !showsIndexedLine;
  const file = useEnvironmentQuery(
    reads
      ? projectHostFile({
          environmentId: props.environmentId,
          input: { cwd: props.cwd, relativePath: surface.relativePath, ref },
        })
      : null,
  );
  // No position key: a published file's tab keeps no scroll offset once it unmounts.
  const fileLineReveal = useFileLineReveal(
    surface.id,
    null,
    reads ? surface.revealLine : null,
    surface.revealRequestId,
  );
  const link = (line: number | undefined) =>
    host?.fileUrl?.({
      repository: surface.repository,
      path: hostFileRepositoryPath(surface),
      ref,
      line,
    }) ?? null;
  // The line is the indexed one, so it names a place only at the indexed revision.
  const pageUrl = link(
    surface.current === true || surface.revision === undefined
      ? undefined
      : (surface.revealLine ?? undefined),
  );
  const openPage = (url: string) => void ensureLocalApi().shell.openExternal(url);

  return (
    // The panel's own focus target, so opening the tab does not land on its first button and
    // show that button's tooltip.
    <div
      className="flex h-full min-h-0 flex-col outline-none"
      data-workspace-focus-default
      tabIndex={-1}
    >
      <div className={FILE_SURFACE_SUBHEADER_CLASS} data-surface-subheader>
        {host?.iconSvg ? <HostPluginIcon svg={host.iconSvg} className="size-3.5" /> : null}
        <span className="shrink-0 text-xs font-medium text-foreground">{hostLabel}</span>
        <span className="min-w-0 flex-1 truncate text-xs text-muted-foreground">
          {surface.relativePath}
        </span>
        <Badge variant="outline">{surface.ref}</Badge>
        {surface.revision !== undefined && surface.current !== true ? (
          <Badge variant="outline">{surface.revision}</Badge>
        ) : null}
        <Badge variant="secondary">
          <T>Read-only</T>
        </Badge>
        {pageUrl !== null ? (
          <FileSurfaceAction
            label={gt`Open on ${{ host: hostLabel }}`}
            onPress={() => openPage(pageUrl)}
          >
            <ExternalLinkIcon className="size-3.5" />
          </FileSurfaceAction>
        ) : null}
      </div>
      {showsIndexedLine && surface.snippet ? (
        <div className="flex min-h-0 flex-1 flex-col items-start gap-3 overflow-y-auto p-3 text-xs">
          <p className="text-muted-foreground">
            <T>
              Line <Var>{surface.snippet.lineNumber}</Var> as <Var>{hostLabel}</Var> indexed it on{" "}
              <Var>{surface.ref}</Var>. The file may have changed since.
            </T>
          </p>
          <div className="flex w-full max-w-full items-center gap-3 overflow-x-auto rounded-md border bg-(--code-background,var(--background)) px-3 py-2 font-mono">
            <span className="shrink-0 tabular-nums text-muted-foreground/70">
              {surface.snippet.lineNumber}
            </span>
            <span className="whitespace-pre">
              <HighlightedSearchLine
                match={{ path: surface.relativePath, ...surface.snippet }}
                path={surface.relativePath}
                theme={theme}
              />
            </span>
          </div>
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              // A plugin with links only has no text to show here: the ref's page opens instead.
              if (surface.readsFiles)
                useRightPanelStore.getState().showCurrentHostFile(props.threadRef, surface.id);
              else {
                const url = link(undefined);
                if (url !== null) openPage(url);
              }
            }}
          >
            <T>Open current version</T>
          </Button>
        </div>
      ) : !reads ? (
        <div className="flex min-h-0 flex-1 items-center justify-center px-6 text-center text-xs text-muted-foreground">
          <T>
            This file opens on <Var>{hostLabel}</Var>.
          </T>
        </div>
      ) : file.data ? (
        <>
          {file.data.truncated ? (
            <FileSurfaceNotice>
              <T>This file is large. Only its beginning is shown.</T>
            </FileSurfaceNotice>
          ) : null}
          <SourceFilePreview
            name={surface.relativePath}
            text={file.data.contents}
            // By its text too: one path at one ref can hold another file's text in another
            // repository, or a newer one once the ref moves.
            cacheKey={`host:${props.environmentId}:${ref}:${projectFileCacheKey(props.cwd, surface.id, file.data.contents)}`}
            onPostRender={fileLineReveal("codeView")}
          />
        </>
      ) : file.error ? (
        <FileSurfaceFailure message={file.error} onRetry={file.refresh} />
      ) : (
        <FileSurfaceLoading />
      )}
    </div>
  );
}

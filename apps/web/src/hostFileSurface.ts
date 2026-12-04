/**
 * Atelier fork: a file as a host's index holds it, opened from a search of the published files.
 * Read-only, and apart from the working copy's file of the same path.
 */
export interface HostFileTarget {
  /** The host plugin's id, which names its label, icon and link template. */
  readonly provider: string;
  /** From the project folder, as the search named it. */
  readonly relativePath: string;
  /** The ref the index follows. */
  readonly ref: string;
  /** The revision the index held, when the host named one. */
  readonly revision?: string;
  /** The remote's `repository` group and the project's folder in it, for the file's link. */
  readonly repository?: string;
  readonly projectPath: string;
  /** Whether the plugin reads the file, so its text shows here. */
  readonly readsFiles: boolean;
  /** The matched line as the index held it, shown while the revision is unknown. */
  readonly snippet?: HostFileSnippet;
}

export interface HostFileSnippet {
  readonly lineNumber: number;
  readonly lineContent: string;
  readonly matchRanges: ReadonlyArray<{ readonly start: number; readonly end: number }>;
}

export type HostFileSurface = {
  id: `host-file:${string}`;
  kind: "host-file";
  revealLine: number | null;
  revealRequestId: number;
  /** The reader asked for the ref's file as it is now, in place of the indexed line. */
  current?: boolean;
} & HostFileTarget;

/**
 * One tab per file at one state of the index, so another match in it moves the highlight and a
 * match at another revision opens beside it.
 */
export function hostFileSurface(
  target: HostFileTarget,
  revealLine: number | null,
  revealRequestId: number,
): HostFileSurface {
  return {
    id: `host-file:${encodeURIComponent(target.provider)}:${encodeURIComponent(target.revision ?? target.ref)}:${target.relativePath}`,
    kind: "host-file",
    provider: target.provider,
    relativePath: target.relativePath,
    ref: target.ref,
    ...(target.revision === undefined ? {} : { revision: target.revision }),
    ...(target.repository === undefined ? {} : { repository: target.repository }),
    projectPath: target.projectPath,
    readsFiles: target.readsFiles,
    ...(target.snippet === undefined ? {} : { snippet: target.snippet }),
    revealLine,
    revealRequestId,
  };
}

const isRange = (range: unknown): range is { start: number; end: number } =>
  typeof range === "object" &&
  range !== null &&
  Number.isSafeInteger((range as { start?: unknown }).start) &&
  Number.isSafeInteger((range as { end?: unknown }).end);

/** A saved host file surface with its id rebuilt, or null when its fields are not usable. */
export function decodeHostFileSurface(surface: object): HostFileSurface | null {
  const saved = surface as Record<string, unknown>;
  const { provider, relativePath, ref, revision, repository, projectPath, readsFiles } = saved;
  if (
    typeof provider !== "string" ||
    typeof relativePath !== "string" ||
    typeof ref !== "string" ||
    typeof projectPath !== "string" ||
    typeof readsFiles !== "boolean" ||
    provider === "" ||
    relativePath === "" ||
    ref === ""
  )
    return null;
  const snippet = saved.snippet as Partial<HostFileSnippet> | undefined;
  const line = saved.revealLine;
  return {
    ...hostFileSurface(
      {
        provider,
        relativePath,
        ref,
        ...(typeof revision === "string" && revision !== "" ? { revision } : {}),
        ...(typeof repository === "string" ? { repository } : {}),
        projectPath,
        readsFiles,
        ...(typeof snippet === "object" &&
        snippet !== null &&
        Number.isSafeInteger(snippet.lineNumber) &&
        typeof snippet.lineContent === "string" &&
        Array.isArray(snippet.matchRanges) &&
        snippet.matchRanges.every(isRange)
          ? { snippet: snippet as HostFileSnippet }
          : {}),
      },
      typeof line === "number" && Number.isSafeInteger(line) && line > 0 ? line : null,
      0,
    ),
    ...(saved.current === true ? { current: true } : {}),
  };
}

/** The path from the repository root, as the host's link and its read name the file. */
export const hostFileRepositoryPath = (
  target: Pick<HostFileTarget, "projectPath" | "relativePath">,
) =>
  target.projectPath === "" ? target.relativePath : `${target.projectPath}/${target.relativePath}`;

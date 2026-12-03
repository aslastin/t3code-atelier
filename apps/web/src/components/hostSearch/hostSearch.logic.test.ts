import type { ProjectHostSearchSource } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  hostEntriesBesideLocal,
  hostEntriesQuery,
  hostFileOpening,
  hostNextLimit,
} from "./hostSearch.logic";

const source = (fields: Partial<ProjectHostSearchSource> = {}): ProjectHostSearchSource => ({
  provider: "perch",
  ref: "main",
  indexRevision: "r41",
  repository: "nest",
  projectPath: "apps/web",
  readsFiles: true,
  ...fields,
});
/** An index that names no revision for its answer. */
const unpinned = (fields: Partial<ProjectHostSearchSource> = {}): ProjectHostSearchSource => {
  const { indexRevision: _unknown, ...rest } = source(fields);
  return rest;
};
const linkOf = (target: { path: string; ref: string; line?: number | undefined }) =>
  `https://perch.example/${target.ref}/${target.path}${target.line === undefined ? "" : `#L${target.line}`}`;
const snippet = { lineNumber: 12, lineContent: "refreshSession()", matchRanges: [] };

describe("host search beside local search", () => {
  it("asks no host for a bare @", () => {
    for (const query of [null, "", "@", " ./", "../"]) expect(hostEntriesQuery(query)).toBeNull();
    expect(hostEntriesQuery("@src/session")).toBe("src/session");
  });

  it("shows a path both sources name once, as the local suggestion", () => {
    expect(
      hostEntriesBesideLocal(
        [
          { path: "src/session", kind: "directory" },
          { path: "src/session/store.ts", kind: "file" },
        ],
        [{ path: "src/session/store.ts" }, { path: "src/session/refresh.ts" }],
      ),
    ).toEqual([{ path: "src/session/refresh.ts" }]);
    // With the host failing or still answering, the local suggestions are all there is.
    expect(hostEntriesBesideLocal([{ path: "a.ts", kind: "file" }], [])).toEqual([]);
  });

  it("asks for a longer list only while the host has more to give", () => {
    const cut = (count: number) => ({ count, truncated: true });
    expect(hostNextLimit(30, 200, cut(30), null)).toBe(90);
    expect(hostNextLimit(90, 200, cut(90), 30)).toBe(200);
    expect(hostNextLimit(200, 200, cut(200), 90)).toBeNull();
    expect(hostNextLimit(30, 200, { count: 12, truncated: false }, null)).toBeNull();
    // A filter after the host's own limit leaves fewer than asked, and a longer list has more.
    expect(hostNextLimit(100, 500, cut(40), null)).toBe(300);
    // A host with a lower limit of its own: the longer list came back the same.
    expect(hostNextLimit(90, 200, cut(50), 50)).toBeNull();
  });

  it("opens a hit at the indexed revision, and never reads for a line that may have moved", () => {
    const target = {
      provider: "perch",
      relativePath: "src/session/refresh.ts",
      ref: "main",
      repository: "nest",
      projectPath: "apps/web",
    };
    const hit = { path: "src/session/refresh.ts" };
    // A plugin that reads: the file at the revision, with the matched line.
    expect(hostFileOpening(source(), { ...hit, snippet }, linkOf)).toEqual({
      kind: "tab",
      target: { ...target, revision: "r41", readsFiles: true },
      line: 12,
    });
    // A plugin with links only: the host's page at the revision, anchored at the line.
    expect(hostFileOpening(source({ readsFiles: false }), { ...hit, snippet }, linkOf)).toEqual({
      kind: "link",
      url: "https://perch.example/r41/apps/web/src/session/refresh.ts#L12",
    });
    // No revision: a matched line shows as indexed, whether or not the plugin reads.
    for (const readsFiles of [true, false])
      expect(hostFileOpening(unpinned({ readsFiles }), { ...hit, snippet }, linkOf)).toEqual({
        kind: "tab",
        target: { ...target, readsFiles, snippet },
      });
    // No revision and no line, as from `@`: the ref's current file.
    expect(hostFileOpening(unpinned(), hit, linkOf)).toEqual({
      kind: "tab",
      target: { ...target, readsFiles: true },
    });
    expect(hostFileOpening(unpinned({ readsFiles: false }), hit, linkOf)).toEqual({
      kind: "link",
      url: "https://perch.example/main/apps/web/src/session/refresh.ts",
    });
    expect(hostFileOpening(source({ readsFiles: false }), hit, () => null)).toEqual({
      kind: "none",
    });
  });
});

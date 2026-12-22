import type { FileDiffMetadata } from "@pierre/diffs";
import { describe, expect, it } from "vite-plus/test";

import { currentFileLine } from "./diffHeaderClick";

type Content =
  | { readonly type: "context"; readonly lines: number }
  | { readonly type: "change"; readonly deletions: number; readonly additions: number };

const hunk = (deletionStart: number, additionStart: number, hunkContent: Content[]) => ({
  deletionStart,
  additionStart,
  hunkContent,
});
const context = (lines: number): Content => ({ type: "context", lines });
const change = (deletions: number, additions: number): Content => ({
  type: "change",
  deletions,
  additions,
});

// Line 50 edited, old lines 600-604 replaced by two, old lines 900-2899 deleted.
const fileDiff = {
  hunks: [
    hunk(47, 47, [context(3), change(1, 1), context(3)]),
    hunk(597, 597, [context(3), change(5, 2), context(3)]),
    hunk(897, 894, [context(3), change(2000, 0), context(3)]),
  ],
} as unknown as FileDiffMetadata;

describe("currentFileLine", () => {
  it("opens a visible context or added row at its own line", () => {
    expect(currentFileLine(fileDiff, { lineNumber: 598, side: "additions" })).toBe(598);
  });

  it("opens a deleted row where its text was in the current file", () => {
    expect(currentFileLine(fileDiff, { lineNumber: 603, side: "deletions" })).toBe(600);
    expect(currentFileLine(fileDiff, { lineNumber: 1186, side: "deletions" })).toBe(897);
  });

  it("opens lines deleted at the end of the file at the last line left", () => {
    const tail = {
      hunks: [hunk(10, 10, [context(3), change(4, 0)])],
    } as unknown as FileDiffMetadata;
    expect(currentFileLine(tail, { lineNumber: 14, side: "deletions" })).toBe(12);
  });

  it("opens a file with no visible row at its first change", () => {
    expect(currentFileLine(fileDiff, null)).toBe(50);
    expect(currentFileLine({ hunks: [] }, null)).toBeNull();
  });
});

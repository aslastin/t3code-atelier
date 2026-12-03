import { describe, expect, it } from "vite-plus/test";

import { appendNewMatches, selectionAfterLocalRows } from "./ProjectContentSearchDialog.logic";

const match = (path: string, lineNumber: number) => ({
  path,
  lineNumber,
  lineContent: "needle",
  matchRanges: [{ start: 0, end: 6 }],
});

describe("appendNewMatches", () => {
  it("keeps shown matches in place and adds the new ones below", () => {
    const shown = [match("b.ts", 3), match("c.ts", 1)];
    // The next round lists an earlier file first and no longer has one it timed out on.
    const next = [match("a.ts", 7), match("b.ts", 3)];
    expect(appendNewMatches(shown, next)).toEqual([
      match("b.ts", 3),
      match("c.ts", 1),
      match("a.ts", 7),
    ]);
    expect(appendNewMatches(shown, [match("c.ts", 1)])).toBe(shown);
  });
});

describe("selectionAfterLocalRows", () => {
  it("keeps a published row selected when local rows arrive above it", () => {
    // The host answered first: its third row is selected, then five local rows come.
    expect(selectionAfterLocalRows(2, { before: 0, after: 5, published: 4, replaced: true })).toBe(
      7,
    );
    // A later batch of changed files adds local rows; the row past the published ones moves too.
    expect(selectionAfterLocalRows(9, { before: 5, after: 8, published: 5, replaced: false })).toBe(
      12,
    );
    // A local row keeps its place while rows are added, and starts over when they are replaced.
    expect(selectionAfterLocalRows(3, { before: 5, after: 8, published: 4, replaced: false })).toBe(
      3,
    );
    expect(selectionAfterLocalRows(3, { before: 5, after: 2, published: 4, replaced: true })).toBe(
      0,
    );
  });
});

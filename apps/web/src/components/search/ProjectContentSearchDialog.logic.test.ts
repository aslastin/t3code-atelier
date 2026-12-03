import { describe, expect, it } from "vite-plus/test";

import { appendNewMatches } from "./ProjectContentSearchDialog.logic";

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

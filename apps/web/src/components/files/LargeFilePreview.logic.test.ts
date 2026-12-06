import { describe, expect, it } from "vite-plus/test";

import { nextCommentedSource } from "./LargeFilePreview.logic";

describe("nextCommentedSource", () => {
  const shown = { text: "one\ntwo", done: false, src: "/file?rev=1" };

  it("marks the file complete when the final download adds no text", () => {
    expect(nextCommentedSource(shown, { ...shown, done: true }, false)).toEqual({
      source: { ...shown, done: true },
      compareLines: false,
    });
    // Completion is not text, so an open draft does not hold it back either.
    expect(nextCommentedSource(shown, { ...shown, done: true }, true)?.source.done).toBe(true);
    expect(nextCommentedSource(shown, shown, false)).toBeNull();
  });

  it("follows a revision whose text is the same", () => {
    const revised = { ...shown, done: true, src: "/file?rev=2" };
    expect(nextCommentedSource({ ...shown, done: true }, revised, false)).toEqual({
      source: revised,
      compareLines: false,
    });
  });

  it("appends a download, waits for a revision's full text, and never moves an open draft", () => {
    const longer = { ...shown, text: "one\ntwo\nthree" };
    expect(nextCommentedSource(shown, longer, false)).toEqual({
      source: longer,
      compareLines: false,
    });
    expect(nextCommentedSource(shown, longer, true)).toBeNull();
    const partial = { text: "changed", done: false, src: "/file?rev=2" };
    expect(nextCommentedSource(shown, partial, false)).toBeNull();
    expect(nextCommentedSource(shown, { ...partial, done: true }, false)).toEqual({
      source: { ...partial, done: true },
      compareLines: true,
    });
  });
});

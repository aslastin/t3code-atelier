import type { CodeViewScrollTarget } from "@pierre/diffs";
import { describe, expect, it } from "vite-plus/test";

import { createCodeViewScrollRestore } from "./useCodeViewScrollRestore";

const rect = (top: number, bottom = top + 20) => ({ top, bottom, left: 0, width: 600 }) as DOMRect;

// A file whose first readable row under the sticky header is `topLineNumber`.
function renderedFile(topLineNumber: number) {
  const row = {
    getAttribute: (name: string) =>
      name === "data-line" ? String(topLineNumber) : "change-addition",
    getBoundingClientRect: () => rect(33),
    nextElementSibling: null,
  };
  return {
    id: "notes.txt",
    element: {
      getBoundingClientRect: () => rect(-500, 2000),
      shadowRoot: { elementFromPoint: () => ({ closest: () => row }) },
    } as unknown as HTMLElement,
  };
}

function viewer(scrollHeight: number, height = 500, topLineNumber: number | null = null) {
  const instance = {
    scrollHeight,
    height,
    scrollTop: 0,
    loaded: true,
    getHeight: () => instance.height,
    getScrollHeight: () => instance.scrollHeight,
    getScrollTop: () => instance.scrollTop,
    getRenderedItems: () =>
      topLineNumber === null ? [{ id: "notes.txt" }] : [renderedFile(topLineNumber)],
    getItem: (id: string) =>
      id === "notes.txt"
        ? { type: "diff", fileDiff: { hunks: instance.loaded ? [{}] : [] } }
        : undefined,
    getTopForItem: (id: string) => (id === "notes.txt" ? 120 : undefined),
    getContainerElement: () =>
      topLineNumber === null
        ? undefined
        : ({ getBoundingClientRect: () => rect(0) } as unknown as HTMLElement),
  };
  // Where Pierre lands each request: an item target at its top less the offset, clamped.
  const scrolls: number[] = [];
  const targets: CodeViewScrollTarget[] = [];
  return {
    instance,
    scrolls,
    targets,
    getInstance: () => instance,
    scrollTo: (target: CodeViewScrollTarget) => {
      targets.push(target);
      if (target.type !== "item") return;
      const top = 120 - (target.offset ?? 0);
      scrolls.push(Math.max(0, Math.min(top, instance.scrollHeight - instance.height)));
    },
  };
}

function mount(
  scopeKey: string,
  view: ReturnType<typeof viewer>,
  settled = true,
  loadMore: (() => void) | null = null,
) {
  const restore = createCodeViewScrollRestore();
  restore.update(scopeKey, settled, loadMore);
  restore.attach(view);
  return restore;
}

describe("createCodeViewScrollRestore", () => {
  // 9500 is the very end and 9469 sits within the last sticky header's height of it.
  it.each([4000])(
    "puts a remounted viewer back at its scope's position %i, not another scope's",
    (scrollTop) => {
      const first = viewer(10_000);
      mount(`thread-a-${scrollTop}`, first).onScroll(scrollTop, first.instance);
      const other = viewer(10_000);
      mount(`thread-b-${scrollTop}`, other).onScroll(1200, other.instance);

      const again = viewer(10_000);
      mount(`thread-a-${scrollTop}`, again);
      expect(again.scrolls).toEqual([scrollTop]);
    },
  );

  // Rows not drawn since the remount, such as review threads, have estimated heights.
  it("puts a remounted viewer back at the line it left, not the same offset", () => {
    const first = viewer(10_000, 500, 18);
    const left = mount("line-scope", first);
    first.instance.scrollTop = 644;
    left.onScroll(644, first.instance);
    left.leave();

    const again = viewer(10_160);
    mount("line-scope", again);
    expect(again.targets).toEqual([
      { type: "line", id: "notes.txt", lineNumber: 18, side: "additions", align: "start" },
    ]);
  });

  // A deferred file is a placeholder without hunks until its patch loads, and files below it
  // stay short placeholders, so the line is reachable only once enough content has loaded.
  it("loads files until the line's file has hunks and the content reaches it", () => {
    const first = viewer(10_000, 500, 18);
    const left = mount("deferred-scope", first);
    first.instance.scrollTop = 644;
    left.onScroll(644, first.instance);
    left.leave();

    const again = viewer(2_000);
    again.instance.loaded = false;
    let loads = 0;
    const restore = mount("deferred-scope", again, false, () => loads++);
    again.instance.loaded = true;
    again.instance.scrollHeight = 1_200;
    restore.flush();
    expect(again.targets).toEqual([]);
    expect(loads).toBe(2);

    again.instance.scrollHeight = 2_000;
    restore.flush();
    expect(again.targets).toEqual([
      { type: "line", id: "notes.txt", lineNumber: 18, side: "additions", align: "start" },
    ]);
  });

  // A page that failed to load leaves nothing to ask for, so a reachable line is not held back.
  it("scrolls to a loaded line when nothing more can load", () => {
    const first = viewer(10_000, 500, 18);
    const left = mount("failed-page-scope", first);
    first.instance.scrollTop = 644;
    left.onScroll(644, first.instance);
    left.leave();

    const again = viewer(1_200);
    mount("failed-page-scope", again, false, null);
    expect(again.targets).toEqual([
      { type: "line", id: "notes.txt", lineNumber: 18, side: "additions", align: "start" },
    ]);
  });

  it("stops loading once the user's scroll has the saved position's files", () => {
    const first = viewer(10_000, 500, 18);
    const left = mount("scrolled-scope", first);
    first.instance.scrollTop = 644;
    left.onScroll(644, first.instance);
    left.leave();

    const again = viewer(800);
    again.instance.loaded = false;
    let loads = 0;
    const restore = mount("scrolled-scope", again, false, () => loads++);
    restore.onScroll(120, again.instance);
    again.instance.scrollHeight = 1_200;
    restore.flush();
    restore.flush();
    expect(loads).toBe(1);
    expect(again.targets).toEqual([]);
  });
});

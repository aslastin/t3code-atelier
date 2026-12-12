import { describe, expect, it } from "vite-plus/test";

import { resizeDialogSize, resolveDialogSizeBounds } from "./contentSearchDialogSize";

const bounds = resolveDialogSizeBounds({
  viewportWidth: 1600,
  viewportHeight: 1000,
  titlebarHeight: 0,
  rootFontSize: 16,
});

describe("resolveDialogSizeBounds", () => {
  it("keeps the palette size as the minimum and the viewport padding as the margin", () => {
    expect(bounds).toEqual({ min: { width: 576, height: 420 }, max: { width: 1568, height: 800 } });
  });

  it("follows a tall titlebar and a larger interface font", () => {
    expect(
      resolveDialogSizeBounds({
        viewportWidth: 1600,
        viewportHeight: 1000,
        titlebarHeight: 120,
        rootFontSize: 20,
      }),
    ).toEqual({ min: { width: 720, height: 525 }, max: { width: 1560, height: 770 } });
  });

  it("never puts the maximum below the minimum in a small window", () => {
    const small = resolveDialogSizeBounds({
      viewportWidth: 500,
      viewportHeight: 400,
      titlebarHeight: 0,
      rootFontSize: 16,
    });
    expect(small.max).toEqual(small.min);
  });
});

describe("resizeDialogSize", () => {
  const start = { width: 600, height: 500 };

  it("grows both sides of a centered dialog, so the size changes by twice the pointer", () => {
    expect(resizeDialogSize(start, null, "e", { x: 50, y: 30 }, bounds)).toEqual({
      width: 700,
      height: 500,
    });
    expect(resizeDialogSize(start, null, "w", { x: -50, y: 30 }, bounds)).toEqual({
      width: 700,
      height: 500,
    });
    expect(resizeDialogSize(start, null, "n", { x: 50, y: -30 }, bounds)).toEqual({
      width: 600,
      height: 560,
    });
    expect(resizeDialogSize(start, null, "sw", { x: -10, y: 20 }, bounds)).toEqual({
      width: 620,
      height: 540,
    });
  });

  it("keeps the saved size of the axis it does not move, even past a small window", () => {
    const saved = { width: 2000, height: 500 };
    expect(resizeDialogSize(start, saved, "s", { x: 80, y: 20 }, bounds)).toEqual({
      width: 2000,
      height: 540,
    });
    expect(resizeDialogSize(start, null, "s", { x: 80, y: 20 }, bounds)).toEqual({
      width: 600,
      height: 540,
    });
    // A corner dragged straight down, give or take a pixel, moves only the height.
    expect(resizeDialogSize(start, saved, "se", { x: 1, y: 20 }, bounds)).toEqual({
      width: 2000,
      height: 540,
    });
  });

  it("keeps a saved size the window hides when a drag pushes against the window's limit", () => {
    const atLimit = { width: bounds.max.width, height: 500 };
    const saved = { width: 2000, height: 500 };
    expect(resizeDialogSize(atLimit, saved, "se", { x: 8, y: 20 }, bounds)).toEqual({
      width: 2000,
      height: 540,
    });
    expect(resizeDialogSize(atLimit, saved, "se", { x: -8, y: 20 }, bounds)).toEqual({
      width: bounds.max.width - 16,
      height: 540,
    });
  });

  it("stops at the bounds", () => {
    expect(resizeDialogSize(start, null, "se", { x: -500, y: -500 }, bounds)).toEqual(bounds.min);
    expect(resizeDialogSize(start, null, "nw", { x: -5000, y: -5000 }, bounds)).toEqual(bounds.max);
  });
});

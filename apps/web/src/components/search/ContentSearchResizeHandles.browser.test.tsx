import "~/index.css";

import { expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { useCommandPaletteStore } from "../../commandPaletteStore";
import { CommandPalette } from "../CommandPalette";
import { CONTENT_SEARCH_DIALOG_SIZE_STORAGE_KEY } from "./contentSearchDialogSize";

// oxlint-disable-next-line t3code/no-mock-soup-in-tests -- Atelier fork test, cleaned up in #200.
vi.mock("./ProjectContentSearchDialog", () => ({
  ProjectContentSearchDialog: () => <p>Search results</p>,
}));

const popup = () => document.querySelector<HTMLElement>("[data-slot='command-dialog-popup']")!;
const handle = (name: string) =>
  document.querySelector<HTMLElement>(`[data-content-search-resize='${name}']`)!;
const box = () => {
  const { left, top, width, height } = popup().getBoundingClientRect();
  return { left, top, width, height };
};
const stored = () => localStorage.getItem(CONTENT_SEARCH_DIALOG_SIZE_STORAGE_KEY);

async function setMode(open: boolean, mode: "command" | "content") {
  await act(() =>
    useCommandPaletteStore.setState({ ...useCommandPaletteStore.getState(), open, mode }),
  );
}

async function drag(from: HTMLElement, dx: number, dy: number) {
  const frame = window.frameElement?.getBoundingClientRect() ?? { left: 0, top: 0 };
  const rect = from.getBoundingClientRect();
  const x = frame.left + rect.left + rect.width / 2;
  const y = frame.top + rect.top + rect.height / 2;
  const mouse = (type: "mousePressed" | "mouseMoved" | "mouseReleased", dx: number, dy: number) =>
    cdp().send("Input.dispatchMouseEvent", {
      type,
      x: x + dx,
      y: y + dy,
      button: "left",
      buttons: type === "mouseReleased" ? 0 : 1,
      clickCount: 1,
    });
  await mouse("mousePressed", 0, 0);
  await mouse("mouseMoved", dx / 2, dy / 2);
  await mouse("mouseMoved", dx, dy);
  await mouse("mouseReleased", dx, dy);
}

it("resizes the content search around its center, remembers the size, and resets it", async () => {
  const viewport = { width: window.innerWidth, height: window.innerHeight };
  await page.viewport(1280, 800);
  localStorage.removeItem(CONTENT_SEARCH_DIALOG_SIZE_STORAGE_KEY);
  useCommandPaletteStore.setState(useCommandPaletteStore.getInitialState(), true);
  try {
    await using screen = await render(<CommandPalette>{null}</CommandPalette>);
    await setMode(true, "content");
    await expect.element(page.getByText("Search results")).toBeVisible();
    // The palette's own size and place: 25vh from the top.
    await vi.waitFor(() => expect(box()).toEqual({ left: 352, top: 200, width: 576, height: 420 }));

    await drag(handle("e"), 50, 0);
    await vi.waitFor(() => expect(box()).toEqual({ left: 302, top: 200, width: 676, height: 420 }));
    expect(JSON.parse(stored()!)).toEqual({ width: 676, height: 420 });

    // The center stays where it was, so the top moves up by half the growth.
    await drag(handle("se"), 20, 40);
    await vi.waitFor(() => expect(box()).toEqual({ left: 282, top: 160, width: 716, height: 500 }));

    // Never past the window minus the viewport's padding: 1rem per side, 10vh top and bottom.
    await drag(handle("nw"), -1000, -1000);
    await vi.waitFor(() => expect(box()).toEqual({ left: 16, top: 80, width: 1248, height: 640 }));
    await drag(handle("s"), 0, -1000);
    await vi.waitFor(() => expect(box()).toMatchObject({ width: 1248, height: 420 }));

    // The command palette keeps its size while a search size is saved.
    await setMode(true, "command");
    await vi.waitFor(() => {
      expect(handle("e")).toBeNull();
      expect(box()).toMatchObject({ left: 352, top: 200, width: 576 });
    });
    expect(box().height).toBeLessThanOrEqual(420);

    await setMode(false, "content");
    await screen.unmount();
    await using _reopened = await render(<CommandPalette>{null}</CommandPalette>);
    await setMode(true, "content");
    await expect.element(page.getByText("Search results")).toBeVisible();
    await vi.waitFor(() => expect(box()).toMatchObject({ width: 1248, height: 420 }));

    // The results scrollbar sits 2px inside the right edge (border and margin); the handle must not cover it.
    const popupRight = popup().getBoundingClientRect().right;
    expect(handle("e").getBoundingClientRect().left).toBeGreaterThanOrEqual(popupRight - 2);
    // No gap between a corner and an edge, where a press would close the search.
    expect(handle("nw").getBoundingClientRect().right).toBeGreaterThanOrEqual(
      handle("n").getBoundingClientRect().left,
    );
    expect(handle("se").getBoundingClientRect().top).toBeLessThanOrEqual(
      handle("e").getBoundingClientRect().bottom,
    );

    // A narrower window shrinks the dialog; a corner dragged straight down keeps the chosen width.
    await page.viewport(900, 800);
    await vi.waitFor(() => expect(box()).toMatchObject({ width: 868, height: 420 }));
    await drag(handle("se"), 0, 20);
    await vi.waitFor(() => expect(box()).toMatchObject({ width: 868, height: 460 }));
    expect(JSON.parse(stored()!)).toEqual({ width: 1248, height: 460 });
    // Below sm there are no handles to reset it, so the saved size does not apply.
    await page.viewport(600, 800);
    await vi.waitFor(() => expect(box().height).toBe(420));
    await page.viewport(1280, 800);
    await vi.waitFor(() => expect(box()).toMatchObject({ width: 1248, height: 460 }));

    await userEvent.dblClick(handle("w"));
    await vi.waitFor(() => expect(box()).toEqual({ left: 352, top: 200, width: 576, height: 420 }));
    expect(stored()).toBeNull();
  } finally {
    localStorage.removeItem(CONTENT_SEARCH_DIALOG_SIZE_STORAGE_KEY);
    await page.viewport(viewport.width, viewport.height);
  }
});

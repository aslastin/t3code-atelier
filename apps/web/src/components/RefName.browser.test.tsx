import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { BranchNameTooltip } from "./BranchNameTooltip";
import { RefName } from "./RefName";

import "~/index.css";

const LONG = "origin/users/alice/feature-search-improvements";

const rows = (names: readonly string[], query?: string, shared?: string) => (
  <div style={{ width: 240 }}>
    {names.map((name) => (
      <RefName
        key={name}
        name={name}
        {...(query !== undefined ? { query } : {})}
        {...(shared !== undefined ? { shared } : {})}
      />
    ))}
  </div>
);

// The left edge of the first character drawn after the folder's ellipsis.
function firstVisibleCharLeft(folder: HTMLElement) {
  const ellipsisRight = folder.firstElementChild!.getBoundingClientRect().right;
  const text = folder.lastElementChild!.firstChild as Text;
  const range = document.createRange();
  for (let index = 0; index < text.length; index++) {
    range.setStart(text, index);
    range.setEnd(text, index + 1);
    const left = range.getBoundingClientRect().left;
    if (left >= ellipsisRight - 0.5) return { left, ellipsisRight };
  }
  return null;
}

describe("RefName", () => {
  it("cuts the folder from the left, flush after its ellipsis, before the last segment", async () => {
    const names = [
      LONG,
      "upstream/t3bot/streaming-projection-perf",
      "upstream/team-t3/fix-provider-update-flicker",
    ];
    await using screen = await render(rows(names));
    const roots = [...screen.container.firstElementChild!.children] as HTMLElement[];
    const parts = roots.map((root) => [...root.children] as HTMLElement[]);

    await vi.waitFor(() =>
      expect(parts.filter(([folder]) => folder!.hasAttribute("data-overflow"))).toHaveLength(3),
    );
    for (const [folder, leaf] of parts) {
      expect(leaf!.querySelector("[data-overflow]")).toBeNull();
      const visible = firstVisibleCharLeft(folder!);
      expect(visible?.left).toBeCloseTo(visible!.ellipsisRight, 0);
      expect(folder!.firstElementChild!.getBoundingClientRect().left).toBeCloseTo(
        folder!.getBoundingClientRect().left,
        0,
      );
    }
  });

  it("lines up rows that share a folder prefix", async () => {
    const shared = "origin/users/alice/";
    const names = [`${shared}fix`, `${shared}feature-search-improvements`, `${shared}a/b`];
    await using screen = await render(rows(names, "alice/f", shared));
    const roots = [...screen.container.firstElementChild!.children] as HTMLElement[];
    const lefts = roots.map((root) => root.children[0]!.getBoundingClientRect().left);

    const shown = (root: HTMLElement) =>
      root.children[0]!.lastElementChild!.textContent! + root.children[1]!.textContent!;
    expect(roots.map(shown)).toEqual(["…/fix", "…/feature-search-improvements", "…/a/b"]);
    expect(new Set(lefts).size).toBe(1);
    expect(roots[0]!.children[1]!.getBoundingClientRect().left).toBeCloseTo(
      roots[1]!.children[1]!.getBoundingClientRect().left,
      1,
    );
    // The shown match is the slash and the "f" after the collapsed "alice".
    const ranges = [...(CSS.highlights.get("t3-ref-name-match") ?? [])];
    expect(ranges.map((range) => range.toString())).toEqual(["/f", "/f"]);
  });

  it("highlights the search match across the folder and the leaf", async () => {
    await using screen = await render(rows([LONG], "alice/feature"));
    const ranges = () => [...(CSS.highlights.get("t3-ref-name-match") ?? [])];

    expect(ranges().map((range) => range.toString())).toEqual(["alice/feature"]);

    await screen.rerender(rows([LONG], ""));
    expect(ranges()).toEqual([]);
  });

  it.each([
    { name: LONG, opens: true },
    { name: "users/alice/fix", opens: false },
  ])(
    "shows the full name of $name on hover, even in a disabled row: $opens",
    async ({ name, opens }) => {
      await using screen = await render(
        // A disabled combobox row turns off pointer events for everything inside it.
        <div style={{ width: 240, pointerEvents: "none" }}>
          <BranchNameTooltip name={<span data-testid="full">{name}</span>}>
            <RefName name={name} data-testid="row" />
          </BranchNameTooltip>
        </div>,
      );
      await vi.waitFor(() =>
        expect(screen.getByTestId("row").element().querySelector("[data-overflow]") !== null).toBe(
          opens,
        ),
      );

      await userEvent.hover(screen.getByTestId("row"));

      if (opens) await expect.element(page.getByTestId("full")).toBeVisible();
      else expect(page.getByTestId("full").query()).toBeNull();
    },
  );
});

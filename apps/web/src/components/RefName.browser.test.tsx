import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render } from "../../test/render";
import { BranchNameTooltip } from "./BranchNameTooltip";
import { RefName } from "./RefName";

import "~/index.css";

const LONG = "origin/users/alice/feature-search-improvements";

const rows = (names: readonly string[], query?: string, collapse?: boolean) => (
  <div style={{ width: 280 }}>
    {names.map((name) => (
      <RefName
        key={name}
        name={name}
        remoteName={name.split("/")[0]}
        {...(query !== undefined ? { query } : {})}
        {...(collapse !== undefined ? { collapse } : {})}
      />
    ))}
  </div>
);

describe("RefName", () => {
  it("starts with the path and cuts the end of the folder, before the last segment", async () => {
    const names = [
      LONG,
      "upstream/t3bot/streaming-projection-perf",
      "upstream/team-t3/fix-provider-update-flicker",
    ];
    await using screen = await render(rows(names));
    const roots = [...screen.container.firstElementChild!.children] as HTMLElement[];
    const parts = roots.map((root) => [...root.lastElementChild!.children] as HTMLElement[]);

    await vi.waitFor(() =>
      expect(parts.filter(([folder]) => folder!.hasAttribute("data-overflow"))).toHaveLength(3),
    );
    for (const [index, [folder, rest]] of parts.entries()) {
      expect(folder!.getBoundingClientRect().left).toBe(roots[index]!.getBoundingClientRect().left);
      expect(rest!.querySelector("[data-overflow]")).toBeNull();
      expect(getComputedStyle(rest!, "::before").content).toBe('"…"');
    }
  });

  it("keeps the path through a folder match whole and cuts the folder after it", async () => {
    const names = ["origin/users/alice/feature-search-improvements", "origin/users/alice/fix"];
    await using screen = await render(rows(names, "use"));
    const roots = [...screen.container.firstElementChild!.children] as HTMLElement[];
    const [kept, rest] = [...roots[0]!.children] as HTMLElement[];

    expect(kept!.lastElementChild!.textContent).toBe("origin/users/");
    await vi.waitFor(() =>
      expect(rest!.querySelector("[data-overflow]")?.textContent).toBe("alice"),
    );
    expect(kept!.hasAttribute("data-overflow")).toBe(false);
    const ranges = [...(CSS.highlights.get("t3-ref-name-match") ?? [])];
    expect(ranges.map((range) => range.toString())).toEqual(["use", "use"]);
  });

  it("leaves a deep kept path's leaf room for its middle-cut tail", async () => {
    const folder = "origin/users/averyverylongfoldername/";
    const names = [`${folder}NOVA-566-ConfigCleaningA`, `${folder}NOVA-566-ConfigCleaningB`];
    await using screen = await render(rows(names, "averyverylongfoldername"));
    const roots = [...screen.container.firstElementChild!.children] as HTMLElement[];

    await vi.waitFor(() =>
      expect(roots[0]!.querySelector("[data-kept][data-overflow]")).not.toBeNull(),
    );
    for (const root of roots) {
      // The cut path's ellipsis starts the row, and its first visible character follows flush.
      const kept = root.querySelector<HTMLElement>("[data-kept]")!;
      const ellipsis = kept.firstElementChild!.getBoundingClientRect();
      const text = kept.lastElementChild!.firstChild as Text;
      const range = document.createRange();
      const lefts = [...text.data].map((_, index) => {
        range.setStart(text, index);
        range.setEnd(text, index + 1);
        return range.getBoundingClientRect().left;
      });
      expect(ellipsis.left).toBeCloseTo(root.getBoundingClientRect().left, 0);
      expect(lefts.find((left) => left >= ellipsis.right - 0.5)).toBeCloseTo(ellipsis.right, 0);
      const leafTail = root.lastElementChild!.querySelector(".peer + span")!;
      expect(leafTail.getBoundingClientRect().right).toBeLessThanOrEqual(
        root.getBoundingClientRect().right + 0.5,
      );
    }
  });

  it("drops the folder fit's slide when the kept path takes the whole folder", async () => {
    const name = "origin/users/alice-of-the-search-team/feature-search-improvements";
    const row = (query: string) => (
      <div style={{ width: 220 }}>
        <RefName name={name} remoteName="origin" query={query} collapse />
      </div>
    );
    await using screen = await render(row("users/"));
    const tail = () =>
      screen.container.querySelector<HTMLElement>(
        "[data-ref-name] > span:last-child > span:last-child",
      )!;
    await vi.waitFor(() => expect(tail().style.translate).not.toBe(""));

    await screen.rerender(row("users/a"));
    expect(screen.container.querySelector("[data-kept] > span:last-child")?.textContent).toBe(
      "…/alice-of-the-search-team",
    );
    expect(tail().style.translate).toBe("");
  });

  it("drops the kept fit's slide when the search no longer keeps a path", async () => {
    const name = "origin/users/averyverylongfoldername/NOVA-566-ConfigCleaningA";
    const row = (query: string) => (
      <div style={{ width: 240 }}>
        <RefName name={name} remoteName="origin" query={query} />
      </div>
    );
    await using screen = await render(row("averyverylongfoldername"));
    const wrapper = () =>
      screen.container.querySelector<HTMLElement>("[data-ref-name] > span:last-child")!;
    await vi.waitFor(() => expect(wrapper().style.translate).not.toBe(""));

    await screen.rerender(row("nova"));
    expect(screen.container.querySelector("[data-kept]")).toBeNull();
    expect(wrapper().style.translate).toBe("");
  });

  it("gives the folder room after a collapse or beside a leaf cut either way", async () => {
    const long = "origin/users/aslastin/DIRECT-140265-EnableBannersUnreachableUrlJob-tests";
    const short = "origin/users/aslastin/fix-login-redirect";
    await using screen = await render(
      <div style={{ width: 240 }}>
        <RefName name={long} remoteName="origin" />
        <RefName name={short} remoteName="origin" query="users/" collapse />
        <RefName name={short} remoteName="origin" />
      </div>,
    );
    const [cutLeaf, collapsed, plain] = [
      ...screen.container.firstElementChild!.children,
    ] as HTMLElement[];
    const folderOf = (root: HTMLElement) => root.lastElementChild!.firstElementChild as HTMLElement;

    // The widened folder refits after the relayout, so wait for its final state.
    await vi.waitFor(() => {
      expect(cutLeaf!.querySelector("[data-wide]")).not.toBeNull();
      expect(folderOf(cutLeaf!).clientWidth).toBeGreaterThan(48);
      expect(folderOf(collapsed!).hasAttribute("data-overflow")).toBe(false);
    });
    expect(folderOf(collapsed!).textContent).toBe("…/aslastin");
    // A leaf that fits beside the folder's 1rem keeps the row as before.
    expect(plain!.querySelector("[data-wide]")).toBeNull();
    expect(plain!.lastElementChild!.lastElementChild!.querySelector("[data-overflow]")).toBeNull();
  });

  it("collapses the folders the search typed, so the rows line up", async () => {
    const names = ["origin/users/alice/fix", "origin/users/alice/feature-search-improvements"];
    await using screen = await render(rows(names, "users/alice/f", true));
    const roots = [...screen.container.firstElementChild!.children] as HTMLElement[];

    expect(roots.map((root) => root.textContent)).toEqual([
      "…/fix",
      "…/feature-search-improvements",
    ]);
    const leafLefts = roots.map(
      (root) => root.lastElementChild!.children[1]!.getBoundingClientRect().left,
    );
    expect(leafLefts[0]).toBeCloseTo(leafLefts[1]!, 1);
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
    { name: LONG, query: "", opens: true },
    { name: "origin/alice/fix", query: "", opens: false },
    { name: "origin/alice/fix", query: "origin/alice/", opens: true },
  ])(
    "shows the full name of $name searching $query on hover, even in a disabled row: $opens",
    async ({ name, query, opens }) => {
      await using screen = await render(
        // A disabled combobox row turns off pointer events for everything inside it.
        <div style={{ width: 240, pointerEvents: "none" }}>
          <BranchNameTooltip name={<span data-testid="full">{name}</span>}>
            <RefName name={name} query={query} collapse data-testid="row" />
          </BranchNameTooltip>
        </div>,
      );
      await vi.waitFor(() =>
        expect(
          screen.getByTestId("row").element().matches("[data-overflow], :has([data-overflow])"),
        ).toBe(opens),
      );

      await userEvent.hover(screen.getByTestId("row"));

      if (opens) await expect.element(page.getByTestId("full")).toBeVisible();
      else expect(page.getByTestId("full").query()).toBeNull();
    },
  );
});

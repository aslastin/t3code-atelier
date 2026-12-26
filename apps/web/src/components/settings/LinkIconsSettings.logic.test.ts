import { compileLinkIcons } from "@t3tools/shared/linkIcons";
import { describe, expect, it } from "vite-plus/test";

import {
  checkLinkIconSites,
  linkIconImportBatches,
  linkIconImportCount,
  linkIconImportPlans,
  probeLinkIcon,
  splitPastedSites,
} from "./LinkIconsSettings.logic";

const site = { patterns: ["example.com", "other.org/x"], file: "a.png" };
const pageX = { patterns: ["example.com/x"], file: "b.png" };
const issues = { patterns: ["example.com/*/b"], file: "c.png" };

describe("checking a link", () => {
  const icons = compileLinkIcons([site, pageX, issues]);
  const probe = (input: string) => {
    const result = probeLinkIcon(input, icons);
    return result.kind === "match" ? result.pattern : result.kind;
  };

  it("reads a link without a scheme as https, even with a link in its query", () => {
    expect(probe("example.com/x/42")).toBe("example.com/x");
    expect(probe("example.com/x?next=https://other.example/")).toBe("example.com/x");
    expect(probe("http://example.com/y")).toBe("example.com");
    expect(probe("other.org/x/1")).toBe("other.org/x");
  });

  it("names the icon, the site that matched, and the ones it beat", () => {
    expect(probeLinkIcon("example.com/x/b", icons)).toEqual({
      kind: "match",
      icon: issues,
      pattern: "example.com/*/b",
      others: [
        { icon: pageX, pattern: "example.com/x" },
        { icon: site, pattern: "example.com" },
      ],
    });
  });

  it("tells an empty field, a non-link and a link without a rule apart", () => {
    expect(probe("  ")).toBe("empty");
    expect(probe("not a link")).toBe("invalid");
    expect(probe("other.example")).toBe("none");
  });
});

describe("checking the sites of an icon", () => {
  it("checks each line on its own and names the icon that already has a site", () => {
    const checks = checkLinkIconSites(
      [
        "Example.com/",
        "",
        "tracker.example.org/a*",
        "a*b.example.org",
        "example.com",
        "other.org/x",
      ],
      [site, pageX],
      null,
    );
    expect(checks).toEqual([
      { kind: "taken", icon: site },
      { kind: "empty" },
      { kind: "problem", problem: "star-in-path" },
      { kind: "problem", problem: "star-in-host" },
      { kind: "repeated" },
      { kind: "taken", icon: site },
    ]);
  });

  it("lets the icon being edited keep its own sites", () => {
    expect(checkLinkIconSites(["example.com", "example.com/x"], [site, pageX], site)).toEqual([
      { kind: "ok", pattern: "example.com" },
      { kind: "taken", icon: pageX },
    ]);
  });

  it("splits sites pasted at once, but never a whole link at a comma in its query", () => {
    expect(splitPastedSites("a.com\nhttps://b.org/x, *.c.net,d.io  ")).toEqual([
      "a.com",
      "https://b.org/x",
      "*.c.net",
      "d.io",
    ]);
    const grafana = "https://grafana.example.com/d/abc/x?var-env=prod,stage&from=now-1h";
    expect(splitPastedSites(grafana)).toEqual([grafana]);
    expect(splitPastedSites(`${grafana}, https://maps.example.com/@55.7,37.6,12z`)).toEqual([
      grafana,
      "https://maps.example.com/@55.7,37.6,12z",
    ]);
  });
});

describe("planning an import", () => {
  const entry = (pattern: string | null, skip: string | null = null) => ({ pattern, skip });
  const items = [
    { patterns: [entry("example.com"), entry("wiki.example.org")], skip: null },
    { patterns: [entry("example.com/x")], skip: null },
    { patterns: [entry("other.org/x"), entry(null, "invalid-pattern")], skip: null },
    { patterns: [entry("new.example.net")], skip: "file-missing" },
  ];

  it("keeps a site another icon has, and keeps an icon whose every site is taken", () => {
    const { plans, emptied } = linkIconImportPlans(items, [site, pageX], false);
    expect(plans.map((plan) => plan.status)).toEqual(["new", "keeps", "keeps", "skipped"]);
    expect(plans[0]!.sites).toEqual([
      { status: "stays", owner: site },
      { status: "new", owner: null },
    ]);
    expect(emptied.size).toBe(0);
  });

  it("moves sites on Replace and names the icons left without any", () => {
    const { plans, emptied } = linkIconImportPlans(items, [site, pageX], true);
    expect(plans.map((plan) => plan.status)).toEqual([
      "replaces",
      "replaces",
      "replaces",
      "skipped",
    ]);
    expect(plans[2]!.sites.map((entry) => entry.status)).toEqual(["moves", "skipped"]);
    expect(emptied).toEqual(new Set([site, pageX]));
    expect(linkIconImportPlans(items.slice(1, 2), [site, pageX], true).emptied).toEqual(
      new Set([pageX]),
    );
  });
});

describe("splitting an import", () => {
  it("starts a new call past the icon count or the payload size, never with an empty one", () => {
    const icon = (size: number) => ({ image: { data: "a".repeat(size) } });
    const sizes = (batches: ReadonlyArray<ReadonlyArray<{ image: { data: string } }>>) =>
      batches.map((batch) => batch.map((item) => item.image.data.length));
    expect(sizes(linkIconImportBatches([icon(1), icon(1), icon(1)], 2, 100))).toEqual([
      [1, 1],
      [1],
    ]);
    expect(sizes(linkIconImportBatches([icon(60), icon(60), icon(150)], 10, 100))).toEqual([
      [60],
      [60],
      [150],
    ]);
    expect(linkIconImportBatches([], 2, 100)).toEqual([]);
  });
});

describe("counting an import", () => {
  it("sends an icon one environment keeps when the import goes to several", () => {
    const statuses = ["keeps", "keeps", "skipped"] as const;
    expect(linkIconImportCount(statuses, false)).toBe(0);
    expect(linkIconImportCount(statuses, true)).toBe(2);
    expect(linkIconImportCount(["new", "replaces", "skipped"], false)).toBe(2);
  });
});

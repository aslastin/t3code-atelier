import { compileLinkIconRules } from "@t3tools/shared/linkIcons";
import { describe, expect, it } from "vite-plus/test";

import {
  linkIconImportBatches,
  linkIconImportCount,
  probeLinkIcon,
} from "./LinkIconsSettings.logic";

describe("checking a link", () => {
  const rules = compileLinkIconRules([
    { pattern: "example.com", file: "a.png" },
    { pattern: "example.com/x", file: "b.png" },
  ]);
  const probe = (input: string) => {
    const result = probeLinkIcon(input, rules);
    return result.kind === "match" ? result.rule.pattern : result.kind;
  };

  it("reads a link without a scheme as https, even with a link in its query", () => {
    expect(probe("example.com/x/42")).toBe("example.com/x");
    expect(probe("example.com/x?next=https://other.example/")).toBe("example.com/x");
    expect(probe("http://example.com/y")).toBe("example.com");
  });

  it("tells an empty field, a non-link and a link without a rule apart", () => {
    expect(probe("  ")).toBe("empty");
    expect(probe("not a link")).toBe("invalid");
    expect(probe("other.example")).toBe("none");
  });
});

describe("splitting an import", () => {
  it("starts a new call past the rule count or the payload size, never with an empty one", () => {
    const rule = (size: number) => ({ image: { data: "a".repeat(size) } });
    const sizes = (batches: ReadonlyArray<ReadonlyArray<{ image: { data: string } }>>) =>
      batches.map((batch) => batch.map((entry) => entry.image.data.length));
    expect(sizes(linkIconImportBatches([rule(1), rule(1), rule(1)], 2, 100))).toEqual([
      [1, 1],
      [1],
    ]);
    expect(sizes(linkIconImportBatches([rule(60), rule(60), rule(150)], 10, 100))).toEqual([
      [60],
      [60],
      [150],
    ]);
    expect(linkIconImportBatches([], 2, 100)).toEqual([]);
  });
});

describe("counting an import", () => {
  it("sends a rule one environment keeps when the import goes to several", () => {
    const statuses = ["keeps", "keeps", "skipped"] as const;
    expect(linkIconImportCount(statuses, false)).toBe(0);
    expect(linkIconImportCount(statuses, true)).toBe(2);
    expect(linkIconImportCount(["new", "replaces", "skipped"], false)).toBe(2);
  });
});

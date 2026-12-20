import { compileLinkIconRules } from "@t3tools/shared/linkIcons";
import { describe, expect, it } from "vite-plus/test";

import { probeLinkIcon } from "./LinkIconsSettings.logic";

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

import { describe, expect, it } from "@effect/vitest";

import { compileLinkIconRules, matchLinkIconRule, parseLinkIconPattern } from "./linkIcons.ts";

describe("parseLinkIconPattern", () => {
  it.each([
    ["example.com", "example.com"],
    ["Example.COM/", "example.com"],
    ["example.com/x/", "example.com/x"],
    ["*.Example.com", "*.example.com"],
    ["*.example.com/docs", "*.example.com/docs"],
    ["example.com:8443/x?tab=1#top", "example.com/x"],
    ["https://tracker.example.com/queue/OPS/7?filter=me#c3", "tracker.example.com/queue/OPS/7"],
    ["http://example.com:8080", "example.com"],
    ["https://*.example.com/x", "*.example.com/x"],
    ["//example.com/a", "example.com/a"],
    ["bücher.example", "xn--bcher-kva.example"],
    ["example.com./x", "example.com/x"],
  ])("reads %s as %s", (input, canonical) => {
    expect(parseLinkIconPattern(input)?.canonical).toBe(canonical);
  });

  it.each([
    "",
    "  ",
    "*.",
    "/x",
    "a*b.example.com",
    "*.*.example.com",
    "user@example.com",
    "https://",
  ])("refuses %j", (input) => {
    expect(parseLinkIconPattern(input)).toBeNull();
  });
});

describe("matchLinkIconRule", () => {
  const rules = compileLinkIconRules(
    [
      "example.com",
      "example.com/x",
      "example.com/y",
      "*.example.com",
      "*.docs.example.com",
      "tracker.example.com/queue/OPS",
    ].map((pattern) => ({ pattern })),
  );
  const match = (href: string) => matchLinkIconRule(rules, href)?.pattern ?? null;

  it("matches a host without its subdomains, and *. without the host", () => {
    expect(match("https://example.com")).toBe("example.com");
    expect(match("https://docs.example.com/start")).toBe("*.example.com");
    expect(match("https://notexample.com")).toBeNull();
  });

  it("matches a path by whole segments", () => {
    expect(match("https://example.com/x")).toBe("example.com/x");
    expect(match("https://example.com/x/")).toBe("example.com/x");
    expect(match("https://example.com/x/42")).toBe("example.com/x");
    expect(match("https://example.com/xyz")).toBe("example.com");
    expect(match("https://example.com/X/42")).toBe("example.com");
  });

  it("ignores scheme, port, query, fragment and host case", () => {
    expect(match("http://EXAMPLE.com:8080/y/1?tab=2#c")).toBe("example.com/y");
    expect(match("ftp://example.com/x")).toBe("example.com/x");
    expect(match("//example.com/x/42")).toBe("example.com/x");
  });

  it("prefers an exact host, then a longer *. host, then a longer path, in any order", () => {
    expect(match("https://tracker.example.com/queue/OPS/7")).toBe("tracker.example.com/queue/OPS");
    expect(match("https://tracker.example.com/queue/DEV/3")).toBe("*.example.com");
    expect(match("https://api.docs.example.com")).toBe("*.docs.example.com");
    const reversed = compileLinkIconRules(rules.map(({ rule }) => rule).toReversed());
    expect(matchLinkIconRule(reversed, "https://example.com/x/42")?.pattern).toBe("example.com/x");
    expect(matchLinkIconRule(reversed, "https://api.docs.example.com")?.pattern).toBe(
      "*.docs.example.com",
    );
  });

  it("matches nothing for a link without a host or a rule that does not parse", () => {
    expect(match("mailto:someone@example.com")).toBeNull();
    expect(match("not a link")).toBeNull();
    expect(compileLinkIconRules([{ pattern: "a*b.example.com" }])).toHaveLength(0);
  });
});

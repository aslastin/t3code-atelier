import { describe, expect, it } from "@effect/vitest";

import {
  compileLinkIcons,
  matchingLinkIcons,
  matchLinkIcon,
  parseLinkIconPattern,
  readLinkIconPattern,
} from "./linkIcons.ts";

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
    ["example.com/*/b/", "example.com/*/b"],
    ["*.example.com/*", "*.example.com/*"],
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

  it.each([
    ["a*b.example.com", "star-in-host"],
    ["*.*.example.com", "star-in-host"],
    ["*example.com", "star-in-host"],
    ["example.com/a*", "star-in-path"],
    ["example.com/**", "star-in-path"],
    ["https://example.com/x/*b", "star-in-path"],
    ["/x", "invalid"],
  ])("says why %j is refused", (input, problem) => {
    expect(readLinkIconPattern(input)).toEqual({ problem });
  });
});

describe("matchLinkIcon", () => {
  const icons = [
    { name: "site", patterns: ["example.com", "other.org/x"] },
    { name: "x", patterns: ["example.com/x"] },
    { name: "y", patterns: ["example.com/y"] },
    { name: "subdomains", patterns: ["*.example.com"] },
    { name: "docs", patterns: ["*.docs.example.com"] },
    { name: "ops", patterns: ["tracker.example.com/queue/OPS"] },
  ];
  const compiled = compileLinkIcons(icons);
  const match = (href: string) => matchLinkIcon(compiled, href)?.pattern ?? null;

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

  it("gives every site or page of an icon that icon", () => {
    expect(matchLinkIcon(compiled, "https://example.com/z")?.icon.name).toBe("site");
    expect(matchLinkIcon(compiled, "https://other.org/x/1")).toEqual({
      icon: icons[0],
      pattern: "other.org/x",
    });
    expect(match("https://other.org/y")).toBeNull();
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
    const reversed = compileLinkIcons(icons.toReversed());
    expect(matchLinkIcon(reversed, "https://example.com/x/42")?.pattern).toBe("example.com/x");
    expect(matchLinkIcon(reversed, "https://api.docs.example.com")?.pattern).toBe(
      "*.docs.example.com",
    );
  });

  it("matches nothing for a link without a host or a pattern that does not parse", () => {
    expect(match("mailto:someone@example.com")).toBeNull();
    expect(match("not a link")).toBeNull();
    expect(compileLinkIcons([{ patterns: ["a*b.example.com", "example.com/a*"] }])).toHaveLength(0);
  });
});

describe("* in a path", () => {
  const winner = (patterns: ReadonlyArray<string>, href: string) => {
    const icons = patterns.map((pattern) => ({ patterns: [pattern] }));
    const forward = matchLinkIcon(compileLinkIcons(icons), href)?.pattern ?? null;
    const backward = matchLinkIcon(compileLinkIcons(icons.toReversed()), href)?.pattern ?? null;
    expect(backward).toBe(forward);
    return forward;
  };

  it.each(["/a/b", "/b/b", "/a/b/c", "/ab/b"])("example.com/*/b matches %s", (path) => {
    expect(winner(["example.com/*/b"], `https://example.com${path}`)).toBe("example.com/*/b");
  });

  it.each(["/b", "/a/x/b", "/a/bb", "/ab", "//b"])("example.com/*/b does not match %s", (path) => {
    expect(winner(["example.com/*/b"], `https://example.com${path}`)).toBeNull();
  });

  it("example.com/* matches every page with a path, not the site itself", () => {
    expect(winner(["example.com/*"], "https://example.com/a")).toBe("example.com/*");
    expect(winner(["example.com/*"], "https://example.com/a/b")).toBe("example.com/*");
    expect(winner(["example.com/*"], "https://example.com/")).toBeNull();
    expect(winner(["example.com/*"], "https://example.com")).toBeNull();
  });

  it("a path with more segments beats a shorter one", () => {
    expect(winner(["example.com/a", "example.com/*/b"], "https://example.com/a/b")).toBe(
      "example.com/*/b",
    );
    expect(winner(["example.com/a", "example.com/*/b"], "https://example.com/a/c")).toBe(
      "example.com/a",
    );
  });

  it("for paths of the same length, a literal segment beats * left to right", () => {
    expect(winner(["example.com/*/b", "example.com/a/*"], "https://example.com/a/b")).toBe(
      "example.com/a/*",
    );
    expect(winner(["example.com/*/*", "example.com/*/b"], "https://example.com/a/b")).toBe(
      "example.com/*/b",
    );
    expect(winner(["example.com/a", "example.com/*"], "https://example.com/a/b")).toBe(
      "example.com/a",
    );
  });

  it("an exact host beats *.host whatever the paths", () => {
    expect(
      winner(["*.example.com/a/b/c", "docs.example.com"], "https://docs.example.com/a/b/c"),
    ).toBe("docs.example.com");
  });

  it("lists every match, the winner first", () => {
    const icons = ["example.com", "example.com/a", "example.com/*/b", "example.com/a/*"].map(
      (pattern) => ({ patterns: [pattern] }),
    );
    expect(
      matchingLinkIcons(compileLinkIcons(icons), "https://example.com/a/b").map(
        (match) => match.pattern,
      ),
    ).toEqual(["example.com/a/*", "example.com/*/b", "example.com/a", "example.com"]);
  });
});

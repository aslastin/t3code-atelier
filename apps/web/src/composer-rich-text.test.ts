import { describe, expect, it } from "vite-plus/test";

import { inlineMarkdownUnits, parseInlineMarkdown } from "./composer-rich-text";

describe("composer rich text markdown", () => {
  it("preserves unmatched markers, escaped markers, and identifiers", () => {
    for (const text of [
      "plain text",
      "snake_case",
      "ملفٌ_اول و ملفٌ_ثاني",
      "файл_один и файл_два",
      "𐐀_𐐁_𐐂 and 𠀀_𠀁_𠀂",
      "unmatched **",
      "** spaced **",
      "\\*literal\\*",
    ]) {
      expect(parseInlineMarkdown(text)).toEqual([{ text, marks: [] }]);
    }
  });

  it.each(["The key sk-****abcd stopped working", "x~~~~y", "~~~a~~~", "~~a~~~", "~~~a~~"])(
    "keeps an unpaired delimiter run literal in %j",
    (text) => {
      expect(parseInlineMarkdown(text)).toEqual([{ text, marks: [] }]);
    },
  );

  it.each(["x = 2*(a+b)*c", 'say*"hi"*', "signal = (7 * 2**3 * 5)**4"])(
    "keeps a delimiter run between a letter and punctuation literal in %j",
    (text) => {
      expect(parseInlineMarkdown(text)).toEqual([{ text, marks: [] }]);
    },
  );

  it("styles emphasis beside CJK punctuation and emoji as the renderer does", () => {
    expect(parseInlineMarkdown("**重要。**请阅读。")).toEqual([
      { text: "重要。", marks: ["bold"] },
      { text: "请阅读。", marks: [] },
    ]);
    expect(parseInlineMarkdown("*hi!*😀")).toEqual([
      { text: "hi!", marks: ["italic"] },
      { text: "😀", marks: [] },
    ]);
    expect(parseInlineMarkdown("😀*(a)*")).toEqual([
      { text: "😀", marks: [] },
      { text: "(a)", marks: ["italic"] },
    ]);
  });

  it("renders triple markers and nested styles", () => {
    expect(parseInlineMarkdown("***both***")).toEqual([
      { text: "both", marks: ["bold", "italic"] },
    ]);
    expect(parseInlineMarkdown("*a **b** c*")).toEqual([
      { text: "a ", marks: ["italic"] },
      { text: "b", marks: ["italic", "bold"] },
      { text: " c", marks: ["italic"] },
    ]);
    expect(parseInlineMarkdown("**a `code` c**")).toEqual([
      { text: "a ", marks: ["bold"] },
      { text: "code", marks: ["bold", "code"] },
      { text: " c", marks: ["bold"] },
    ]);
    expect(parseInlineMarkdown("***a** b*")).toEqual([
      { text: "a", marks: ["italic", "bold"] },
      { text: " b", marks: ["italic"] },
    ]);
    expect(parseInlineMarkdown("___a__ b_")).toEqual([
      { text: "a", marks: ["italic", "bold"] },
      { text: " b", marks: ["italic"] },
    ]);
    expect(parseInlineMarkdown("***a** b")).toEqual([
      { text: "*", marks: [] },
      { text: "a", marks: ["bold"] },
      { text: " b", marks: [] },
    ]);
  });

  // regression: #25180 underscores in URLs and paths were read as emphasis
  it("keeps underscores inside URLs, paths, and filenames literal", () => {
    for (const text of [
      "Read https://example.com/_handle_/status/1 and open src/__test__.tsx",
      "https://example.com/~_user_/a",
      "_build_/file.ts",
      "edit __init__.py, then",
      "see __init__.py:42",
      "open src/_a.ts_ and example.com/_handle_.",
      "/" + "_".repeat(50_000) + "a",
    ]) {
      expect(parseInlineMarkdown(text)).toEqual([{ text, marks: [] }]);
    }
    for (const [text, styled, mark, rest] of [
      ["_see src/a_b.ts_ now", "see src/a_b.ts", "italic", " now"],
      ["_read/write access_ now", "read/write access", "italic", " now"],
      ["__read/write access__ now", "read/write access", "bold", " now"],
      ["_see src/_a.ts_(optional)", "see src/_a.ts", "italic", "(optional)"],
      ["__see src/__a.ts__(optional)", "see src/__a.ts", "bold", "(optional)"],
      ["_see src/_a.ts_.", "see src/_a.ts", "italic", "."],
      ["_notes.md_ here", "notes.md", "italic", " here"],
      ["_файл_один.py_ now", "файл_один.py", "italic", " now"],
      ["_my_file.py is broken_ now", "my_file.py is broken", "italic", " now"],
      ["_e.g._ this", "e.g.", "italic", " this"],
      ["_and_/or", "and", "italic", "/or"],
    ] as const) {
      expect(parseInlineMarkdown(text)).toEqual([
        { text: styled, marks: [mark] },
        { text: rest, marks: [] },
      ]);
    }
    for (const [text, first, second, mark] of [
      ["_yes_/_no_", "yes", "no", "italic"],
      ["__yes__/__no__.", "yes", "no", "bold"],
      ["_a_b_/_no_", "a_b", "no", "italic"],
    ] as const) {
      expect(parseInlineMarkdown(text).slice(0, 3)).toEqual([
        { text: first, marks: [mark] },
        { text: "/", marks: [] },
        { text: second, marks: [mark] },
      ]);
    }
    expect(parseInlineMarkdown("and/_or_")).toEqual([
      { text: "and/", marks: [] },
      { text: "or", marks: ["italic"] },
    ]);
    expect(parseInlineMarkdown("_build_/file.ts and _x_, __init__.py and __y__")).toEqual([
      { text: "_build_/file.ts and ", marks: [] },
      { text: "x", marks: ["italic"] },
      { text: ", __init__.py and ", marks: [] },
      { text: "y", marks: ["bold"] },
    ]);
  });

  it("keeps code span contents literal", () => {
    expect(parseInlineMarkdown("`**not bold**`")).toEqual([
      { text: "**not bold**", marks: ["code"] },
    ]);
    expect(parseInlineMarkdown("``a ` **b** `` **c**")).toEqual([
      { text: "``a ` **b** `` ", marks: [] },
      { text: "c", marks: ["bold"] },
    ]);
  });

  it("parses web links, with styles inside their labels", () => {
    const href = "https://t3.codes";
    expect(parseInlineMarkdown(`see [project website](${href}).`)).toEqual([
      { text: "see ", marks: [] },
      { text: "project website", marks: ["link"], href },
      { text: ".", marks: [] },
    ]);
    expect(parseInlineMarkdown(`[a **b** \`c\`](${href})`)).toEqual([
      { text: "a ", marks: ["link"], href },
      { text: "b", marks: ["link", "bold"], href },
      { text: " ", marks: ["link"], href },
      { text: "c", marks: ["link", "code"], href },
    ]);
    expect(parseInlineMarkdown(`**see [docs](${href})**`)).toEqual([
      { text: "see ", marks: ["bold"] },
      { text: "docs", marks: ["bold", "link"], href },
    ]);
    expect(parseInlineMarkdown(`[a](${href})[b](https://x.dev)`)).toEqual([
      { text: "a", marks: ["link"], href },
      { text: "b", marks: ["link"], href: "https://x.dev" },
    ]);
    const wiki = "https://en.wikipedia.org/wiki/Foo_(bar)";
    expect(parseInlineMarkdown(`[w](${wiki})`)).toEqual([
      { text: "w", marks: ["link"], href: wiki },
    ]);
    // A label ends at its `]`: emphasis opened outside cannot close inside it.
    expect(parseInlineMarkdown(`*a [b* c](${href})`)).toEqual([
      { text: "*a ", marks: [] },
      { text: "b* c", marks: ["link"], href },
    ]);
    expect(parseInlineMarkdown(`\\![a](${href})`)).toEqual([
      { text: "\\!", marks: [] },
      { text: "a", marks: ["link"], href },
    ]);
    expect(parseInlineMarkdown(`[ a ](${href})`)).toEqual([{ text: " a ", marks: ["link"], href }]);
    // Delimiter runs with nothing between them are text, so they label a link like any text.
    expect(parseInlineMarkdown(`before [****](${href}) after`)).toEqual([
      { text: "before ", marks: [] },
      { text: "****", marks: ["link"], href },
      { text: " after", marks: [] },
    ]);
    expect(parseInlineMarkdown(`[~~~~](${href})`)).toEqual([
      { text: "~~~~", marks: ["link"], href },
    ]);
    expect(parseInlineMarkdown(`[a \`b](${href}) c\``)).toEqual([
      { text: "a `b", marks: ["link"], href },
      { text: " c`", marks: [] },
    ]);
    expect(inlineMarkdownUnits("[a](https://x.y)")).toEqual({
      marks: [null, ["link"], ...Array.from({ length: 14 }, () => null)],
      hrefs: [undefined, "https://x.y", ...Array.from({ length: 14 }, () => undefined)],
    });
  });

  it.each([
    "![image](https://t3.codes/a.png)",
    "\\[label](https://t3.codes)",
    "[relative](./src/a.ts)",
    "[mail](mailto:a@b.c)",
    "[spaced](https://t3.codes/a b)",
    "[](https://t3.codes)",
    "[label] (https://t3.codes)",
    "`[code](https://t3.codes)`",
    "[   ](https://t3.codes)",
    "[x](https://t3.codes/?tag=foo\\))",
    "[x](https://t3.codes/?src=\uFFFC)",
  ])("keeps %s literal", (text) => {
    expect(parseInlineMarkdown(text).some((span) => span.marks.includes("link"))).toBe(false);
  });
});

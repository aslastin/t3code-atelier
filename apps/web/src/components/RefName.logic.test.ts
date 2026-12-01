import { describe, expect, it } from "vite-plus/test";

import { findRefNameMatch, splitRefName } from "./RefName.logic";

describe("splitRefName", () => {
  it.each([
    ["origin/users/alice/fix-login", "origin/users/alice/", "fix-login"],
    ["main", "", "main"],
    ["/main", "", "/main"],
    ["origin/", "", "origin/"],
  ])("splits %j", (name, folder, leaf) => {
    expect(splitRefName(name)).toEqual({ folder, leaf });
  });
});

describe("findRefNameMatch", () => {
  it.each([
    ["origin/users/alice/fix-login", " Alice/Fix ", { start: 13, end: 22 }],
    // The pickers also match the search sanitized as a new ref name.
    ["users/alice/fix-login", "fix login", { start: 12, end: 21 }],
    ["fix/long-folder/fix-login", "fix", { start: 16, end: 19 }],
    ["main", "", null],
    ["main", "dev", null],
    // Lowercasing İ adds a code unit, so offsets would point past the match.
    ["İ/main", "main", null],
  ])("finds %j in %j", (name, query, match) => {
    expect(findRefNameMatch(name, query)).toEqual(match);
  });
});

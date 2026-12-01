import { describe, expect, it } from "vite-plus/test";

import {
  findRefNameMatch,
  findShownRefNameMatch,
  sharedRefFolder,
  splitRefName,
} from "./RefName.logic";

describe("sharedRefFolder", () => {
  it.each([
    [["server/users/alice/fix", "server/users/alice/feature/x"], "server/users/alice/"],
    [["server/users/alice/fix", "server/users/bob/fix"], "server/users/"],
    // Every leaf keeps showing, so a name that ends where others' folders go stops the prefix.
    [["origin/users/alice", "origin/users/alice/fix"], "origin/users/"],
    [["main", "origin/main"], ""],
    [["a/x", "a/y"], ""],
    [["origin/users/alice/fix"], ""],
  ])("finds the folders %j share", (names, shared) => {
    expect(sharedRefFolder(names)).toBe(shared);
  });
});

describe("splitRefName", () => {
  it.each([
    ["origin/users/alice/fix-login", "", "origin/users/alice/", "fix-login"],
    ["main", "", "", "main"],
    ["/main", "", "", "/main"],
    ["origin/", "", "", "origin/"],
    ["server/users/alice/fix", "server/users/alice/", "…/", "fix"],
    ["server/users/alice/fix", "server/users/", "…/alice/", "fix"],
    ["main", "server/users/", "", "main"],
  ])("splits %j sharing %j", (name, shared, folder, leaf) => {
    expect(splitRefName(name, shared)).toEqual({ folder, leaf });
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

describe("findShownRefNameMatch", () => {
  it.each([
    // Shown as "…/alice/fix-login".
    ["server/users/alice/fix-login", "alice", "server/users/", { start: 2, end: 7 }],
    ["server/users/alice/fix-login", "users/al", "server/users/", { start: 1, end: 4 }],
    ["server/users/alice/fix-login", "server", "server/users/", null],
    ["server/users/alice/fix-login", "alice", "", { start: 13, end: 18 }],
  ])("maps the match in %j for %j sharing %j", (name, query, shared, match) => {
    expect(findShownRefNameMatch(name, query, shared)).toEqual(match);
  });
});

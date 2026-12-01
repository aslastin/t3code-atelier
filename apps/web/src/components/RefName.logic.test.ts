import { describe, expect, it } from "vite-plus/test";

import { collapsesRefFolders, findRefNameMatch, refNameView } from "./RefName.logic";

const remote = (name: string) => ({ name, remoteName: "origin" });

describe("findRefNameMatch", () => {
  it.each([
    [{ name: "origin/users/alice/fix-login" }, " Alice/Fix ", { start: 13, end: 22 }],
    // The pickers also match the search sanitized as a new ref name.
    [{ name: "users/alice/fix-login" }, "fix login", { start: 12, end: 21 }],
    // A leading match comes first, then one in the last segment, then the first anywhere.
    [{ name: "fix/long-folder/fix-login" }, "fix", { start: 0, end: 3 }],
    [remote("origin/users/alice/users"), "users", { start: 7, end: 12 }],
    [{ name: "team/fix-folder/fix-login" }, "fix", { start: 16, end: 19 }],
    [{ name: "team/fix-folder/login" }, "fix", { start: 5, end: 8 }],
    [{ name: "main" }, "", null],
    [{ name: "main" }, "dev", null],
    // Lowercasing İ adds a code unit, so offsets would point past the match.
    [{ name: "İ/main" }, "main", null],
  ])("finds %j in %j", (ref, query, match) => {
    expect(findRefNameMatch(ref, query)).toEqual(match);
  });
});

describe("collapsesRefFolders", () => {
  it.each([
    [[remote("origin/users/alice/fix"), remote("origin/users/bob/fix")], "users/", true],
    [[remote("origin/users/alice/fix"), { name: "users/bob/fix" }], "users/", true],
    [[remote("origin/users/alice/fix"), remote("origin/users/bob/fix")], "origin/users/", true],
    // Only folders typed through their slash collapse.
    [[remote("origin/users/alice/fix")], "use", false],
    [[remote("origin/users/alice/fix")], "", false],
    // Typed from the middle of the path, the folders before the match stay.
    [[remote("origin/users/alice/fix")], "alice/", false],
    [[remote("origin/users/alice/fix"), remote("origin/team/users/fix")], "users/", false],
    // `…/` is no shorter than a one-letter folder.
    [[{ name: "a/x" }, { name: "a/y" }], "a/", false],
    [[], "users/", false],
  ])("collapses %j for %j: %s", (refs, query, collapse) => {
    expect(collapsesRefFolders(refs, query)).toBe(collapse);
  });
});

describe("refNameView", () => {
  it.each([
    [{ name: "origin/users/alice/fix-login" }, "", false, "origin/users/alice/", "fix-login", null],
    [{ name: "main" }, "", false, "", "main", null],
    [{ name: "/main" }, "", false, "", "/main", null],
    [{ name: "origin/" }, "", false, "", "origin/", null],
    [remote("origin/users/alice/fix"), "users/", true, "…/alice/", "fix", { start: 1, end: 2 }],
    [remote("origin/users/alice/fix"), "users/alice/f", true, "…/", "fix", { start: 1, end: 3 }],
    [remote("origin/users/alice"), "users/", true, "…/", "alice", { start: 1, end: 2 }],
    [
      remote("origin/users/alice/fix"),
      "users/",
      false,
      "origin/users/alice/",
      "fix",
      { start: 7, end: 13 },
    ],
  ])("shows %j for %j collapsing %s", (ref, query, collapse, folder, leaf, match) => {
    expect(refNameView(ref, query, collapse)).toEqual({
      folder,
      leaf,
      collapsed: folder.startsWith("…"),
      match,
    });
  });
});

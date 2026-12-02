import { expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import { HostPluginFindByBranchOutput, VcsPluginListCommitsOutput } from "./plugins.ts";

const decodeListCommits = Schema.decodeUnknownExit(VcsPluginListCommitsOutput);
const decodeFound = Schema.decodeUnknownExit(HostPluginFindByBranchOutput);
const decodeFoundSync = Schema.decodeSync(HostPluginFindByBranchOutput);
const decodeCommitTime = (time: string) =>
  decodeListCommits({ commits: [{ revision: "r1", subject: "s", time }] })._tag;

it("takes a commit time only as an ISO 8601 date and time that exists", () => {
  expect(decodeCommitTime("2026-11-16T08:10:04-05:00")).toBe("Success");
  expect(decodeCommitTime("2026-01-01T00:00:00.000Z")).toBe("Success");
  expect(decodeCommitTime("2024-02-29T12:00:00Z")).toBe("Success");
  // Date.parse rolls the first over to March 2 and reads the second as a year.
  expect(decodeCommitTime("2026-02-30T12:00:00Z")).toBe("Failure");
  expect(decodeCommitTime("0")).toBe("Failure");
  expect(decodeCommitTime("2026-11-16")).toBe("Failure");
  expect(decodeCommitTime("2026-11-16T25:00:00Z")).toBe("Failure");
});

it("takes a host's null time as no time, and a time only as ISO 8601", () => {
  const decode = (time: unknown) =>
    decodeFound({
      number: 1,
      url: "https://perch.example/review/1",
      state: "open",
      mergedAt: time,
    })._tag;
  expect(decode(null)).toBe("Success");
  expect(decode("2026-11-29T23:26:41.022867Z")).toBe("Success");
  expect(decode("yesterday")).toBe("Failure");
});

it("takes a host's null head or reason as none, and cuts a long reason with an ellipsis", () => {
  const decode = (fields: {
    mergeable: boolean;
    mergeBlockedReason?: string | null;
    headSha?: string | null;
  }) =>
    decodeFoundSync({
      number: 1,
      url: "https://perch.example/review/1",
      state: "open",
      ...fields,
    });
  expect(decode({ mergeable: true, mergeBlockedReason: null, headSha: null })).toEqual({
    number: 1,
    url: "https://perch.example/review/1",
    state: "open",
    mergeable: true,
  });
  const reason = decode({
    mergeable: false,
    mergeBlockedReason: "x".repeat(300),
  })?.mergeBlockedReason;
  expect(reason).toBe(`${"x".repeat(199)}…`);
  expect(decode({ mergeable: false, mergeBlockedReason: "Needs a ship" })?.mergeBlockedReason).toBe(
    "Needs a ship",
  );
});

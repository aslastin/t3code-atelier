import { expect, it } from "vite-plus/test";
import * as Schema from "effect/Schema";

import { VcsPluginCommitListOutput } from "./plugins.ts";

const decodeCommitList = Schema.decodeUnknownExit(VcsPluginCommitListOutput);
const decodeCommitTime = (time: string) =>
  decodeCommitList({ commits: [{ revision: "r1", subject: "s", time }] })._tag;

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

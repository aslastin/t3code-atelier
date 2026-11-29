import type { ReviewDiffPreviewSource } from "@t3tools/contracts";
import { expect, it } from "vite-plus/test";

import { parseReviewFilePatch } from "./reviewFilePatch.logic";

const sourceOf = (line: string): ReviewDiffPreviewSource => ({
  id: "branch-range",
  kind: "branch-range",
  title: "Changes",
  baseRef: "main",
  headRef: null,
  diff: ["diff --git a/f b/f", "--- a/f", "+++ b/f", "@@ -5 +5 @@", "-old", `+${line}`, ""].join(
    "\n",
  ),
  files: [{ path: "f", previousPath: null, additions: 1, deletions: 1 }],
  diffHash: line,
  truncated: false,
});

const fileOf = (requestKey: string, line: string) => {
  const patch = parseReviewFilePatch(requestKey, sourceOf(line), "diff-panel:dark");
  return patch?.kind === "files" ? patch.files[0] : undefined;
};

it("gives a refetched patch for the same request the object the diff view already holds", () => {
  const first = fileOf("request-a", "new");
  expect(first?.name).toBe("f");
  // A refetch that returns the same patch keeps the unchanged lines the view loaded into it.
  expect(fileOf("request-a", "new")).toBe(first);
  // A changed patch, or the same patch in another view, is a file of its own.
  expect(fileOf("request-a", "newer")).not.toBe(first);
  expect(fileOf("request-b", "new")).not.toBe(first);
});

it("reads a patch afresh once the diff view loaded its unchanged lines", () => {
  const first = fileOf("request-c", "new")!;
  // As the diff view hydrates it: lines around the change may have moved since, unseen in the patch.
  first.isPartial = false;
  expect(fileOf("request-c", "new")).not.toBe(first);
});

import type { FileDiffMetadata } from "@pierre/diffs";
import type { ReviewDiffPreviewSource } from "@t3tools/contracts";

import { getRenderablePatch } from "~/lib/diffRendering";
import { LRUCache } from "~/lib/lruCache";

// The diff view keeps the unchanged lines it loaded with the object it was given, and drops a
// load that finishes after that object was replaced. A refetch that returns the same patch for
// the same request therefore gets the same object back. Only the same request: the same patch in
// another view can sit in different surrounding lines.
const reusedFiles = new LRUCache<FileDiffMetadata>(256, 32 * 1024 * 1024);

/** One file's patch from the review RPC, parsed for the diff panel; `requestKey` names the request. */
export function parseReviewFilePatch(
  requestKey: string,
  source: ReviewDiffPreviewSource,
  cacheScope: string,
) {
  let patch = getRenderablePatch(source.diff, cacheScope, { compactPartialHunkOffsets: true });
  if (patch?.kind === "files" && patch.files.length === 1 && source.files?.length === 1) {
    const stat = source.files[0]!;
    const file = { ...patch.files[0]!, name: stat.path };
    if (stat.previousPath !== null) file.prevName = stat.previousPath;
    else delete file.prevName;
    patch = { ...patch, files: [file] };
  }
  if (patch?.kind !== "files") return patch;
  const files = patch.files.map((file) => {
    const key = [requestKey, file.cacheKey ?? "", file.name, file.prevName ?? ""].join("\0");
    const seen = reusedFiles.get(key);
    if (seen !== null) return seen;
    reusedFiles.set(key, file, file.additionCharacterCount + file.deletionCharacterCount + 1);
    return file;
  });
  return { ...patch, files };
}

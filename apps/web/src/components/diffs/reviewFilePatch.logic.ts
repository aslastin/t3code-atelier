import type { FileDiffMetadata } from "@pierre/diffs";
import type { ReviewDiffPreviewSource } from "@t3tools/contracts";

import { getRenderablePatch } from "~/lib/diffRendering";
import { LRUCache } from "~/lib/lruCache";

// The diff view drops a load of unchanged lines that finishes after its object was replaced, so
// a refetch of the same patch for the same request keeps the object while it is unloaded. Once
// loaded, lines around the change may have moved unseen (a patch need not name its blobs).
const reusedFiles = new LRUCache<WeakRef<FileDiffMetadata>>(256, 256);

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
    const seen = reusedFiles.get(key)?.deref();
    if (seen?.isPartial === true) return seen;
    reusedFiles.set(key, new WeakRef(file), 1);
    return file;
  });
  return { ...patch, files };
}

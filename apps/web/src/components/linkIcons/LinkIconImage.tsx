import type { EnvironmentId, LinkIconFile } from "@t3tools/contracts";
import { type ReactNode, useState } from "react";

import { useAssetUrlState } from "../../assets/assetUrls";
import { cn } from "../../lib/utils";

/**
 * Atelier fork: a link icon the environment's server keeps. Shows `fallback` if the file cannot
 * be loaded, and an empty box of the same size while it loads.
 */
export function LinkIconImage({
  environmentId,
  file,
  className,
  fallback,
}: {
  environmentId: EnvironmentId | null;
  file: LinkIconFile;
  className?: string;
  fallback: ReactNode;
}) {
  const asset = useAssetUrlState(environmentId, { _tag: "link-icon", file });
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  if (asset._tag === "Failure" || (asset._tag === "Success" && asset.url === failedUrl)) {
    return fallback;
  }
  if (asset._tag !== "Success") return <span className={cn("inline-block", className)} />;
  return (
    <img
      src={asset.url}
      alt=""
      draggable={false}
      className={cn("object-contain", className)}
      onError={() => setFailedUrl(asset.url)}
    />
  );
}

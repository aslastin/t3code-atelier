import type { SourceControlDefinition } from "@t3tools/client-runtime/source-control-clients";
import { cn } from "../lib/utils";

/**
 * Atelier fork: a host plugin's icon. Plugin SVG is shown as an image, so markup in it never
 * runs and it keeps its own colours.
 */
export function HostPluginIcon({
  svg,
  className,
}: {
  readonly svg: string;
  readonly className?: string | undefined;
}) {
  return (
    <img
      alt=""
      aria-hidden
      draggable={false}
      // An image has no size of its own here: unsized, an SVG fills whatever holds it.
      className={cn("size-4 shrink-0", className)}
      src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`}
    />
  );
}

/**
 * Atelier fork: which host a pull request row belongs to, beside its number as an issue row shows
 * its tracker. Nothing for a host T3 Code ships: only a plugin's rows carry a mark.
 */
export function HostPluginChangeRequestMark({
  host,
  className,
}: {
  readonly host: SourceControlDefinition;
  readonly className?: string | undefined;
}) {
  const svg = host.changeRequestIconSvg ?? host.iconSvg;
  if (svg === undefined) return null;
  return (
    <span role="img" aria-label={host.label} className={cn("inline-flex shrink-0", className)}>
      <HostPluginIcon svg={svg} className="size-3" />
    </span>
  );
}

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
      className={cn("shrink-0", className)}
      src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`}
    />
  );
}

import { useAtomValue } from "@effect/atom-react";
import {
  changeRequestHostFinderAtom,
  type SourceControlDefinition,
} from "@t3tools/client-runtime/source-control-clients";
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

const changeRequestMarkSvg = (host: SourceControlDefinition) =>
  host.changeRequestIconSvg ?? host.iconSvg;

/**
 * Atelier fork: the plugin host that marks the pull request at `url`, found from the address alone
 * so a row never carries another host's mark. None for a host T3 Code ships.
 */
export function useChangeRequestMarkHost(url: string | undefined) {
  const findHost = useAtomValue(changeRequestHostFinderAtom);
  const host = url === undefined ? undefined : findHost(url);
  return host !== undefined && changeRequestMarkSvg(host) !== undefined ? host : undefined;
}

/** Atelier fork: tells a plugin host's pull request row from another host's. */
export function HostPluginChangeRequestMark({
  host,
  id,
  className,
}: {
  readonly host: SourceControlDefinition;
  readonly id?: string | undefined;
  readonly className?: string | undefined;
}) {
  const svg = changeRequestMarkSvg(host);
  if (svg === undefined) return null;
  return (
    <span
      id={id}
      role="img"
      aria-label={host.label}
      className={cn("inline-flex shrink-0", className)}
    >
      <HostPluginIcon svg={svg} className="size-3" />
    </span>
  );
}

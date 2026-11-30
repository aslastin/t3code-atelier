import {
  hostPluginLinkIconSvg,
  isMonochromeSourceControlIcon,
  sourceControlClientForLink,
} from "@t3tools/client-runtime/source-control-clients";
import type { ImageSourcePropType } from "react-native";

import { hostPluginIconImage, type HostPluginIconImages } from "../native/HostPluginIconImages";
import { SOURCE_CONTROL_LINK_ICON_SOURCES } from "./markdownLinkIcons.generated";

export interface MarkdownLinkIcon {
  readonly source: ImageSourcePropType;
  /** A mark drawn in the text colour takes the link's colour; a coloured mark keeps its own. */
  readonly tints: boolean;
}

// `vp run sync:link-icons` renders each host's artwork into the bundled image this reads.
// Atelier fork: a host plugin has no bundled image, so its SVG is drawn at run time; the icon is
// null until that finishes. Its change request links get the plugin's second icon.
export function markdownLinkIcon(
  host: string,
  plugins?: { readonly url: string; readonly drawn: HostPluginIconImages },
): MarkdownLinkIcon | null {
  const definition = sourceControlClientForLink(host, plugins?.url);
  const pluginSvg = definition ? hostPluginLinkIconSvg(definition, plugins?.url ?? null) : null;
  if (pluginSvg !== null) {
    const uri = plugins ? hostPluginIconImage(plugins.drawn, pluginSvg) : null;
    return uri === null ? null : { source: { uri }, tints: false };
  }
  const source = definition && SOURCE_CONTROL_LINK_ICON_SOURCES[definition.kind];
  return definition?.icon && source
    ? { source, tints: isMonochromeSourceControlIcon(definition.icon) }
    : null;
}

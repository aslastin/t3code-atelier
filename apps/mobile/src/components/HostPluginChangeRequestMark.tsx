import { useAtomValue } from "@effect/atom-react";
import {
  changeRequestMarkSvg,
  sourceControlClientsAtom,
} from "@t3tools/client-runtime/source-control-clients";
import { View } from "react-native";
import { SvgXml } from "react-native-svg";

/** Atelier fork: tells a plugin host's pull request from another host's. */
export function HostPluginChangeRequestMark(props: {
  readonly url: string;
  readonly size: number;
}) {
  const host = useAtomValue(sourceControlClientsAtom).findByChangeRequestUrl(props.url);
  const svg = host === undefined ? undefined : changeRequestMarkSvg(host);
  if (host === undefined || svg === undefined) return null;
  return (
    <View accessibilityLabel={host.label} style={{ width: props.size, height: props.size }}>
      <SvgXml xml={svg} width="100%" height="100%" />
    </View>
  );
}

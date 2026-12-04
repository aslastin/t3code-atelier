import { useRef, useSyncExternalStore } from "react";
import { Platform, View } from "react-native";
import Svg, { SvgXml } from "react-native-svg";

// Atelier fork: link icons in native text are images. A built-in host's is bundled at build
// time; a host plugin's SVG arrives at run time, so it is drawn off screen once and kept as PNG.

const TILE_SIZE = 48;

// Replaced, never changed in place, so a reader holding one sees when an icon is ready.
let images: ReadonlyMap<string, string> = new Map();
const failed = new Set<string>();
let pending: ReadonlyArray<string> = [];
const listeners = new Set<() => void>();

function notify() {
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export type HostPluginIconImages = ReadonlyMap<string, string>;

/**
 * The PNG of a plugin's SVG icon among the drawn ones, or null until it has been drawn. Asking
 * starts the drawing.
 */
export function hostPluginIconImage(drawn: HostPluginIconImages, svg: string): string | null {
  const image = drawn.get(svg);
  if (image !== undefined) return image;
  if (!failed.has(svg) && !pending.includes(svg)) {
    pending = [...pending, svg];
    queueMicrotask(notify);
  }
  return null;
}

/** The icons drawn so far; a new value whenever one finishes, so text showing one renders again. */
export function useHostPluginIconImages(): HostPluginIconImages {
  return useSyncExternalStore(subscribe, () => images);
}

function finish(svg: string, base64: string | undefined) {
  if (base64)
    images = new Map(images).set(svg, `data:image/png;base64,${base64.replace(/\s/g, "")}`);
  else failed.add(svg);
  pending = pending.filter((entry) => entry !== svg);
  notify();
}

export function HostPluginIconRasterizer() {
  const queue = useSyncExternalStore(subscribe, () => pending);
  return queue.map((svg) => <IconCapture key={svg} svg={svg} />);
}

const CAPTURE_SIZE = Platform.OS === "ios" ? { width: TILE_SIZE, height: TILE_SIZE } : undefined;

function captureIcon(view: Svg, svg: string) {
  try {
    view.toDataURL((base64?: string) => finish(svg, base64), CAPTURE_SIZE);
  } catch {
    finish(svg, undefined);
  }
}

function IconCapture(props: { readonly svg: string }) {
  const started = useRef(false);
  const capture = (view: Svg | null) => {
    if (!view || started.current) return;
    started.current = true;
    requestAnimationFrame(() => captureIcon(view, props.svg));
  };
  return (
    <View
      pointerEvents="none"
      style={{ position: "absolute", left: -TILE_SIZE * 4, top: 0, opacity: 0 }}
    >
      <Svg ref={capture} width={TILE_SIZE} height={TILE_SIZE}>
        <SvgXml
          xml={props.svg}
          width={TILE_SIZE}
          height={TILE_SIZE}
          onError={() => finish(props.svg, undefined)}
        />
      </Svg>
    </View>
  );
}

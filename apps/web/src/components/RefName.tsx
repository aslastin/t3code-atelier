import { type ComponentProps, useLayoutEffect, useRef } from "react";

import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import { findShownRefNameMatch, splitRefName } from "./RefName.logic";
import { MiddleTruncate } from "./ui/middle-truncate";

const MATCH_HIGHLIGHT = "t3-ref-name-match";
let matchHighlight: Highlight | null = null;

// A highlight paints the match without splitting the text nodes the cuts measure, and without
// layout work as the virtualized rows mount.
function highlightMatch(root: HTMLElement, shown: string, start: number, end: number) {
  if (typeof Highlight === "undefined" || !CSS.highlights) return null;
  const nodes: Text[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, (node) =>
    node.parentElement?.getAttribute("aria-hidden") === "true"
      ? NodeFilter.FILTER_REJECT
      : NodeFilter.FILTER_ACCEPT,
  );
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    nodes.push(node as Text);
  }
  if (nodes.map((node) => node.data).join("") !== shown) return null;
  const range = new Range();
  let offset = 0;
  for (const node of nodes) {
    const length = node.length;
    if (start >= offset && start < offset + length) range.setStart(node, start - offset);
    if (end > offset && end <= offset + length) range.setEnd(node, end - offset);
    offset += length;
  }
  if (matchHighlight === null) {
    matchHighlight = new Highlight();
    CSS.highlights.set(MATCH_HIGHLIGHT, matchHighlight);
  }
  matchHighlight.add(range);
  return range;
}

// Folders queued in one commit or resize delivery fit together, as MiddleTruncate's heads do:
// all reads, then all writes. The writes only clip and translate, so they cause no layout.
const pendingFits = new Set<HTMLElement>();

function scheduleFit(folder: HTMLElement) {
  if (pendingFits.size === 0) queueMicrotask(fitPendingFolders);
  pendingFits.add(folder);
}

function fitPendingFolders() {
  const folders = [...pendingFits].filter((folder) => folder.isConnected);
  pendingFits.clear();
  const cuts = folders.map(measureCut);
  folders.forEach((folder, index) => {
    const cut = cuts[index] ?? null;
    const text = folder.lastElementChild as HTMLElement;
    const leaf = folder.nextElementSibling as HTMLElement | null;
    folder.toggleAttribute("data-cut", cut !== null);
    // A collapsed prefix cuts the name too, so the full-name tooltip still applies.
    folder.toggleAttribute("data-overflow", cut !== null || folder.hasAttribute("data-collapsed"));
    text.style.clipPath = cut ? `inset(-0.25em 0 -0.25em ${cut.hidden}px)` : "";
    const translate = cut && cut.gap > 0 ? `-${cut.gap}px 0` : "";
    text.style.translate = translate;
    if (leaf) leaf.style.translate = translate;
  });
}

// An overflowing folder shows its end after a leading ellipsis. It hides the characters under
// the ellipsis and the partial one after it, then slides itself and the leaf left over the gap
// that leaves, so the ellipsis sits flush on every row.
function measureCut(folder: HTMLElement): { hidden: number; gap: number } | null {
  const ellipsis = folder.firstElementChild as HTMLElement;
  const text = folder.lastElementChild as HTMLElement;
  const node = text.firstChild;
  // Rects, not offset sizes, which round to whole pixels. An earlier fit's translate moves
  // the text's rect but not the widths within it.
  const width = folder.getBoundingClientRect().width;
  const textRect = text.getBoundingClientRect();
  if (!(node instanceof Text) || textRect.width <= width + 0.5) return null;
  const textLeft = textRect.left;
  const range = document.createRange();
  const widthTo = (end: number) => {
    if (end === 0) return 0;
    range.setStart(node, 0);
    range.setEnd(node, end);
    return range.getBoundingClientRect().right - textLeft;
  };
  // Justified to the end, the text starts this far left of the folder.
  const visibleFrom = textRect.width - width + ellipsis.getBoundingClientRect().width;
  let low = 0;
  let high = node.length;
  while (low < high) {
    const mid = (low + high) >> 1;
    if (widthTo(mid) >= visibleFrom) high = mid;
    else low = mid + 1;
  }
  if (/[\uDC00-\uDFFF]/.test(node.data[low] ?? "")) low += 1;
  const hidden = widthTo(low);
  return { hidden, gap: Math.max(0, hidden - visibleFrom) };
}

/**
 * Atelier fork: a ref name for picker rows. Its folder is cut first, from the left, so the last
 * segment stays whole; only a last segment that alone does not fit is cut in the middle.
 */
export function RefName({
  name,
  query = "",
  shared = "",
  className,
  ...props
}: Omit<ComponentProps<"span">, "children"> & {
  name: string;
  query?: string;
  /** The folders every row in the list shares, from `sharedRefFolder`. */
  shared?: string;
}) {
  const leafRef = useRef<HTMLSpanElement>(null);
  const folderRef = useRef<HTMLSpanElement>(null);
  const { folder, leaf } = splitRefName(name, shared);
  const shown = folder + leaf;
  const match = findShownRefNameMatch(name, query, shared);
  const start = match?.start;
  const end = match?.end;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fits the folder's DOM text and refits it through a ResizeObserver
  useLayoutEffect(() => {
    const element = folderRef.current;
    // The folder span is keyed by its text, so a new folder is a new element to fit.
    if (element === null || folder === "") return;
    scheduleFit(element);
    return observeResize(element, () => scheduleFit(element));
  }, [folder]);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers the match's range with the CSS highlight registry
  useLayoutEffect(() => {
    // The root's own ref belongs to the caller, such as a tooltip trigger.
    const root = leafRef.current?.parentElement ?? null;
    if (root === null || start === undefined || end === undefined) return;
    const range = highlightMatch(root, shown, start, end);
    return () => {
      if (range !== null) matchHighlight?.delete(range);
    };
  }, [shown, start, end]);
  return (
    // A disabled picker row turns off pointer events, but its name still answers hover for the
    // full-name tooltip; the row ignores the click either way.
    <span
      {...props}
      className={cn("pointer-events-auto flex min-w-0 overflow-hidden whitespace-pre", className)}
    >
      {folder ? (
        // Justified to the end, an overflowing folder spills out of its start.
        <span
          ref={folderRef}
          key={folder}
          data-collapsed={shown === name ? undefined : true}
          className="group/folder relative flex min-w-4 justify-end overflow-hidden text-muted-foreground"
        >
          <span
            aria-hidden
            className="invisible absolute inset-y-0 left-0 group-data-cut/folder:visible"
          >
            …
          </span>
          <span className="shrink-0">{folder}</span>
        </span>
      ) : null}
      <MiddleTruncate
        // Keyed so a leaf that loses its folder drops the folder fit's translate.
        key={folder ? "leaf" : "whole"}
        ref={leafRef}
        value={leaf}
        showTitle={false}
        className={cn("shrink-0", folder && "max-w-[calc(100%-(--spacing(4)))]")}
      />
    </span>
  );
}

import {
  type ComponentProps,
  type CSSProperties,
  type RefObject,
  useLayoutEffect,
  useRef,
} from "react";

import { observeResize } from "~/lib/observeResize";
import { cn } from "~/lib/utils";
import { type ListedRefName, refNameView } from "./RefName.logic";
import { MiddleTruncate, splitForMiddleTruncate } from "./ui/middle-truncate";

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
// all reads, then all writes. The writes clip and translate, which cause no layout; only a row
// whose leaf is cut either way relayouts, once, to widen its folder.
const pendingFits = new Set<HTMLElement>();

function scheduleFit(folder: HTMLElement) {
  if (pendingFits.size === 0) queueMicrotask(fitPendingFolders);
  pendingFits.add(folder);
}

function fitPendingFolders() {
  const folders = [...pendingFits].filter((folder) => folder.isConnected);
  pendingFits.clear();
  const fits = folders.map((folder) =>
    folder.hasAttribute("data-kept") ? measureStartCut(folder) : measureSlack(folder),
  );
  const wides = folders.map(
    (folder) => !folder.hasAttribute("data-kept") && leafIsCutAnyway(folder),
  );
  folders.forEach((folder, index) => {
    const fit = fits[index] ?? null;
    const kept = folder.hasAttribute("data-kept");
    if (!kept) folder.nextElementSibling?.toggleAttribute("data-wide", wides[index]);
    const text = kept ? (folder.lastElementChild as HTMLElement) : folder;
    const hidden = typeof fit === "number" ? 0 : (fit?.hidden ?? 0);
    const slide = typeof fit === "number" ? fit : (fit?.gap ?? 0);
    folder.toggleAttribute("data-overflow", fit !== null);
    text.style.clipPath = !fit
      ? ""
      : kept
        ? `inset(-0.25em 0 -0.25em ${hidden}px)`
        : `inset(-0.25em ${slide}px -0.25em 0)`;
    const translate = slide > 0 ? `-${slide}px 0` : "";
    if (kept) text.style.translate = translate;
    const rest = folder.nextElementSibling;
    if (rest instanceof HTMLElement) rest.style.translate = translate;
  });
}

// A leaf too long for the row even beside the folder's 1rem is middle-cut either way, so the
// folder gets a fair share instead. Text widths do not depend on the boxes, so this is stable.
function leafIsCutAnyway(folder: HTMLElement) {
  const rest = folder.nextElementSibling;
  const box = folder.parentElement;
  if (!(rest instanceof HTMLElement) || box === null) return false;
  const range = document.createRange();
  const walker = document.createTreeWalker(rest, NodeFilter.SHOW_TEXT);
  let width = 0;
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    range.selectNodeContents(node);
    width += range.getBoundingClientRect().width;
  }
  const rem = parseFloat(getComputedStyle(document.documentElement).fontSize) || 16;
  return width > box.clientWidth - rem;
}

// A kept path too wide for its room spills out of its start, behind a leading ellipsis. Its
// text hides the characters under the ellipsis and the partial one after it, then slides left,
// with the rest of the name, over the gap that leaves, so the ellipsis sits flush.
function measureStartCut(kept: HTMLElement): { hidden: number; gap: number } | null {
  const ellipsis = kept.firstElementChild as HTMLElement;
  const text = kept.lastElementChild as HTMLElement;
  const node = text.firstChild;
  // Rects, not offset sizes, which round to whole pixels; a translate moves only the rect.
  const width = kept.getBoundingClientRect().width;
  const textRect = text.getBoundingClientRect();
  if (!(node instanceof Text) || textRect.width <= width + 0.5) return null;
  const range = document.createRange();
  const widthTo = (end: number) => {
    if (end === 0) return 0;
    range.setStart(node, 0);
    range.setEnd(node, end);
    return range.getBoundingClientRect().right - textRect.left;
  };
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

// An overflowing folder is cut after its last whole character: the partial glyph is clipped
// and the rest of the name slides left over the slack, where its leading ellipsis sits flush.
function measureSlack(folder: HTMLElement): number | null {
  const text = folder.firstChild;
  if (!(text instanceof Text) || folder.scrollWidth <= folder.clientWidth) return null;
  const range = document.createRange();
  const left = folder.getBoundingClientRect().left;
  const width = folder.clientWidth;
  const widthTo = (end: number) => {
    if (end === 0) return 0;
    range.setStart(text, 0);
    range.setEnd(text, end);
    return range.getBoundingClientRect().right - left;
  };
  let fits = 0;
  let over = text.length;
  while (over - fits > 1) {
    const mid = (fits + over) >> 1;
    if (widthTo(mid) <= width) fits = mid;
    else over = mid;
  }
  if (/[\uD800-\uDBFF]/.test(text.data[fits - 1] ?? "")) fits -= 1;
  // A collapsed folder down to its leading "…/" says nothing; the cut's ellipsis stands alone.
  if (folder.hasAttribute("data-collapsed") && fits <= 2) fits = 0;
  return Math.max(0, width - widthTo(fits));
}

// A kept path leaves the leaf "/…" and its middle-cut tail, or "/" and all of a short leaf,
// after any cut folder's "…".
// Measuring it would cost a layout per row, so caps and digits count wide.
function estimateWidthEm(text: string) {
  let em = 0;
  for (const char of text) em += char === "…" ? 1 : /[A-Z0-9_mwMW]/.test(char) ? 0.7 : 0.47;
  return Math.ceil(em * 10) / 10;
}

// Fits a cut span's DOM text and refits it through a ResizeObserver. The span is keyed by its
// text, so a new text is a new element to fit.
function useFit(ref: RefObject<HTMLSpanElement | null>, text: string) {
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- fits the span's DOM text and refits it through a ResizeObserver
  useLayoutEffect(() => {
    const element = ref.current;
    if (element === null || text === "") return;
    scheduleFit(element);
    return observeResize(element, () => scheduleFit(element));
  }, [ref, text]);
}

/**
 * Atelier fork: a ref name for picker rows. It starts with its path and cuts the end of its
 * folder first, so the last segment stays whole; only a last segment that alone does not fit
 * is cut in the middle.
 */
export function RefName({
  name,
  remoteName,
  query = "",
  collapse = false,
  className,
  ...props
}: Omit<ComponentProps<"span">, "children"> &
  Partial<Pick<ListedRefName, "remoteName">> & {
    name: string;
    query?: string;
    /** Whether the list's rows fold the folders the search covers, from `collapsesRefFolders`. */
    collapse?: boolean;
  }) {
  const leafRef = useRef<HTMLSpanElement>(null);
  const keptRef = useRef<HTMLSpanElement>(null);
  const folderRef = useRef<HTMLSpanElement>(null);
  const view = refNameView({ name, remoteName }, query, collapse);
  const { kept, folder, leaf, collapsed, match } = view;
  const folderHead = folder.slice(0, -1);
  const shown = kept + folder + leaf;
  const tail = splitForMiddleTruncate(leaf)?.tail;
  const leafRoom = `${folderHead ? "…" : ""}${tail === undefined ? `/${leaf}` : `/…${tail}`}`;
  const start = match?.start;
  const end = match?.end;
  useFit(keptRef, kept);
  useFit(folderRef, folderHead);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- registers the match's range with the CSS highlight registry
  useLayoutEffect(() => {
    // The root's own ref belongs to the caller, such as a tooltip trigger.
    const root = leafRef.current?.closest<HTMLElement>("[data-ref-name]") ?? null;
    if (root === null || start === undefined || end === undefined) return;
    const range = highlightMatch(root, shown, start, end);
    return () => {
      if (range !== null) matchHighlight?.delete(range);
    };
  }, [shown, start, end]);
  return (
    // A disabled picker row turns off pointer events, but its name still answers hover for the
    // full-name tooltip; the row ignores the click either way. A collapsed name is cut too.
    <span
      {...props}
      data-ref-name=""
      data-overflow={collapsed || undefined}
      className={cn("pointer-events-auto flex min-w-0 overflow-hidden whitespace-pre", className)}
    >
      {kept ? (
        // The path through the match's segment stays whole; only a very deep one is cut, from
        // the start, so the match still shows.
        <span
          ref={keptRef}
          // Keyed so React does not reuse the node and its imperative clip.
          key={kept}
          data-kept=""
          className="group/kept relative flex min-w-0 shrink-0 justify-end overflow-hidden text-muted-foreground"
          style={{ maxWidth: `calc(100% - ${estimateWidthEm(leafRoom)}em)` }}
        >
          <span
            aria-hidden
            className="invisible absolute inset-y-0 left-0 group-data-overflow/kept:visible"
          >
            …
          </span>
          <span className="shrink-0">{kept}</span>
        </span>
      ) : null}
      {kept || folderHead ? (
        <span
          // Keyed so a row that loses its kept path drops the kept fit's slide.
          key={kept ? "kept" : "plain"}
          className="flex min-w-0 flex-1"
        >
          {folderHead ? (
            // Cut like MiddleTruncate's head: the next span carries the ellipsis, so it sits flush.
            <span
              ref={folderRef}
              // Keyed so React does not reuse the node and its imperative clip.
              key={folderHead}
              data-collapsed={(collapsed && !kept) || undefined}
              className="peer min-w-0 overflow-hidden text-muted-foreground"
            >
              {folderHead}
            </span>
          ) : null}
          <span
            // Keyed so a leaf that loses its cut folder drops the fit's translate, and so the leaf
            // refits from scratch when a collapse ends: a cut leaf's own "…" would keep it cut.
            key={folderHead ? (collapsed ? "collapsed" : "cut") : "whole"}
            className={cn(
              "flex min-w-0 shrink-0 peer-data-overflow:before:text-muted-foreground peer-data-overflow:before:content-['…']",
              // A kept path already starts the row, so the rest of the folder may fold away. A folder
              // after a collapse, or beside a leaf cut either way, gets a fair share of the row.
              kept
                ? "max-w-full"
                : collapsed
                  ? "max-w-[calc(100%-max(1rem,min(40%,var(--folder-room))))]"
                  : "max-w-[calc(100%-(--spacing(4)))] data-wide:max-w-[calc(100%-max(1rem,min(40%,var(--folder-room))))]",
            )}
            style={{ "--folder-room": `${estimateWidthEm(`${folderHead}…`)}em` } as CSSProperties}
          >
            <span className="text-muted-foreground">/</span>
            <MiddleTruncate ref={leafRef} value={leaf} showTitle={false} />
          </span>
        </span>
      ) : (
        <MiddleTruncate ref={leafRef} value={leaf} showTitle={false} />
      )}
    </span>
  );
}

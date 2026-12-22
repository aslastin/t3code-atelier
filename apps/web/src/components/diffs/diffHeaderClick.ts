import type { FileDiffMetadata } from "@pierre/diffs";

export function getDiffHeaderClickAction(event: MouseEvent) {
  const path = event.composedPath();
  // Controls own their actions; handling the chevron here too would toggle twice.
  for (const node of path) {
    if (node instanceof HTMLButtonElement || node instanceof HTMLAnchorElement) return null;
  }
  const title = path.find(
    (node): node is HTMLElement => node instanceof HTMLElement && node.hasAttribute("data-title"),
  );
  if (title?.textContent) {
    return {
      type: "open" as const,
      filePath: title.textContent,
      fileKey: getDiffHeaderFileKey(title),
      visibleRow: firstVisibleDiffRow(title),
    };
  }

  const header = path.find(
    (node): node is HTMLElement =>
      node instanceof HTMLElement && node.hasAttribute("data-diffs-header"),
  );
  const fileKey = header ? getDiffHeaderFileKey(header) : null;
  return fileKey ? { type: "toggle" as const, fileKey } : null;
}

export function getDiffHeaderFileKey(header: HTMLElement) {
  const root = header.getRootNode();
  // Pierre renders the prefix through a slot; its React controls live on the shadow host.
  return root instanceof ShadowRoot
    ? (root.host.querySelector("[data-diff-file-key]")?.getAttribute("data-diff-file-key") ?? null)
    : null;
}

export interface VisibleDiffRow {
  readonly lineNumber: number;
  readonly side: "additions" | "deletions";
}

/**
 * The first line of this file's diff a reader sees below its header, found by position alone:
 * a hit test misses rows under hunk separators and under a horizontally scrolled column's gutter.
 */
function firstVisibleDiffRow(title: HTMLElement): VisibleDiffRow | null {
  const root = title.getRootNode();
  const header = title.closest("[data-diffs-header]");
  if (!(root instanceof ShadowRoot) || !header) return null;
  const y = header.getBoundingClientRect().bottom + 1;
  const bottom = scrollViewport(root.host)?.bottom ?? Number.POSITIVE_INFINITY;
  // Unified rows and split view's right column number lines as the file is now; the left
  // column stands in where the right one shows a deletion only as filler.
  for (const side of ["[data-unified], [data-additions]", "[data-deletions]"]) {
    const column = root.querySelector(`:is(${side}) > [data-content]`);
    const line = column ? visibleLineRow(column, y, bottom) : null;
    const lineNumber = Number(line?.getAttribute("data-line"));
    if (!line || !Number.isInteger(lineNumber)) continue;
    const deleted = line.getAttribute("data-line-type") === "change-deletion";
    return { lineNumber, side: deleted ? "deletions" : "additions" };
  }
  return null;
}

function visibleLineRow(column: Element, y: number, bottom: number) {
  const row = [...column.children].find((child) => child.getBoundingClientRect().bottom > y);
  if (!row) return null;
  // A row cut by the header is not the first one the user could read, unless it fills the view.
  const next = row.nextElementSibling;
  const cut = row.getBoundingClientRect().top < y - 1 && next?.hasAttribute("data-line");
  for (const candidate of next && cut ? [next, row] : [row]) {
    const line = nearestLineRow(candidate);
    const bounds = line?.getBoundingClientRect();
    if (bounds && bounds.bottom > y && bounds.top < bottom) return line;
  }
  return null;
}

function scrollViewport(element: Element) {
  for (let node = element.parentElement; node; node = node.parentElement) {
    const { overflowY } = getComputedStyle(node);
    if (overflowY === "auto" || overflowY === "scroll") return node.getBoundingClientRect();
  }
  return null;
}

// A separator or a comment row stands for the line after it, or before it at the end.
function nearestLineRow(row: Element) {
  for (let next: Element | null = row; next; next = next.nextElementSibling) {
    if (next.hasAttribute("data-line")) return next;
  }
  for (let previous = row.previousElementSibling; previous;) {
    if (previous.hasAttribute("data-line")) return previous;
    previous = previous.previousElementSibling;
  }
  return null;
}

/**
 * The line to open the current file at: the visible row's own line, where a deleted row's text
 * was, or the first change when no row is in view.
 */
export function currentFileLine(
  fileDiff: Pick<FileDiffMetadata, "hunks">,
  row: VisibleDiffRow | null,
): number | null {
  if (row?.side === "additions") return row.lineNumber;
  for (const hunk of fileDiff.hunks) {
    let deletionLine = hunk.deletionStart;
    let additionLine = hunk.additionStart;
    for (const [index, content] of hunk.hunkContent.entries()) {
      if (content.type === "context") {
        deletionLine += content.lines;
        additionLine += content.lines;
        continue;
      }
      const holdsRow =
        row !== null &&
        row.lineNumber >= deletionLine &&
        row.lineNumber < deletionLine + content.deletions;
      if (row === null || holdsRow) {
        // Lines deleted at the end of the file leave the last line before them.
        const atEnd = content.additions === 0 && index === hunk.hunkContent.length - 1;
        return Math.max(1, atEnd ? additionLine - 1 : additionLine);
      }
      deletionLine += content.deletions;
      additionLine += content.additions;
    }
  }
  return row === null ? null : currentFileLine(fileDiff, null);
}

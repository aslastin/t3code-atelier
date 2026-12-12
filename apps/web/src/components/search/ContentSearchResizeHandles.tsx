import { type MouseEvent, type PointerEvent, useState } from "react";

import { readLocalStorageValue, writeLocalStorageValue } from "~/hooks/useLocalStorage";
import { cn } from "~/lib/utils";

import {
  CONTENT_SEARCH_DIALOG_SIZE_STORAGE_KEY,
  DIALOG_SIZE_PROPERTY,
  type DialogSize,
  type ResizeHandle,
  StoredDialogSize,
  dialogSizeValue,
  resizeDialogSize,
  resolveDialogSizeBounds,
} from "./contentSearchDialogSize";

// Handles sit just outside the border, so the results scrollbar inside it stays clickable.
// Edges meet the corners: a press in a gap would reach the backdrop and close the search.
const HANDLES: ReadonlyArray<{
  readonly handle: ResizeHandle;
  readonly cursor: string;
  readonly className: string;
}> = [
  { handle: "n", cursor: "ns-resize", className: "inset-x-2 -top-2 h-2 cursor-ns-resize" },
  { handle: "s", cursor: "ns-resize", className: "inset-x-2 -bottom-2 h-2 cursor-ns-resize" },
  { handle: "w", cursor: "ew-resize", className: "inset-y-2 -left-2 w-2 cursor-ew-resize" },
  { handle: "e", cursor: "ew-resize", className: "inset-y-2 -right-2 w-2 cursor-ew-resize" },
  { handle: "nw", cursor: "nwse-resize", className: "-top-2 -left-2 size-4 cursor-nwse-resize" },
  { handle: "ne", cursor: "nesw-resize", className: "-top-2 -right-2 size-4 cursor-nesw-resize" },
  {
    handle: "sw",
    cursor: "nesw-resize",
    className: "-bottom-2 -left-2 size-4 cursor-nesw-resize",
  },
  {
    handle: "se",
    cursor: "nwse-resize",
    className: "-right-2 -bottom-2 size-4 cursor-nwse-resize",
  },
];

function readSavedSize() {
  return readLocalStorageValue(CONTENT_SEARCH_DIALOG_SIZE_STORAGE_KEY, null, StoredDialogSize);
}

function saveSize(size: DialogSize | null) {
  writeLocalStorageValue(CONTENT_SEARCH_DIALOG_SIZE_STORAGE_KEY, size, null, StoredDialogSize);
}

/** Matches the viewport style React renders, so an unchanged save leaves nothing stale. */
function showSize(viewport: HTMLElement, size: DialogSize | null) {
  viewport.style.setProperty(DIALOG_SIZE_PROPERTY.width, dialogSizeValue("width", size));
  viewport.style.setProperty(DIALOG_SIZE_PROPERTY.height, dialogSizeValue("height", size));
}

function findViewport(element: HTMLElement) {
  return element.closest<HTMLElement>("[data-slot='command-dialog-viewport']");
}

function readBounds(viewport: HTMLElement) {
  const titlebarHeight = Number.parseFloat(
    getComputedStyle(viewport).getPropertyValue("--command-titlebar-height"),
  );
  return resolveDialogSizeBounds({
    viewportWidth: viewport.clientWidth,
    viewportHeight: viewport.clientHeight,
    titlebarHeight: Number.isFinite(titlebarHeight) ? titlebarHeight : 0,
    rootFontSize: Number.parseFloat(getComputedStyle(document.documentElement).fontSize),
  });
}

interface ActiveDrag {
  readonly handle: ResizeHandle;
  readonly target: HTMLElement;
  readonly viewport: HTMLElement;
  readonly pointerId: number;
  readonly startX: number;
  readonly startY: number;
  readonly start: DialogSize;
  readonly saved: DialogSize | null;
  readonly startStyle: { readonly width: string; readonly height: string };
  pointerX: number;
  pointerY: number;
  size: DialogSize;
  moved: boolean;
  frame: number | null;
  onBlur: () => void;
}

function createDialogResizeDrag() {
  let drag: ActiveDrag | null = null;

  const flush = () => {
    const active = drag;
    if (!active) return;
    const delta = { x: active.pointerX - active.startX, y: active.pointerY - active.startY };
    if (Math.abs(delta.x) > 2 || Math.abs(delta.y) > 2) active.moved = true;
    // Read each frame: the window can be resized while the pointer is held.
    const bounds = readBounds(active.viewport);
    active.size = resizeDialogSize(active.start, active.saved, active.handle, delta, bounds);
    showSize(active.viewport, active.size);
  };

  /** Without `commit` the handles are unmounting, and React owns the viewport's style again. */
  const finish = (commit: boolean) => {
    const active = drag;
    if (!active) return;
    if (active.frame !== null) cancelAnimationFrame(active.frame);
    window.removeEventListener("blur", active.onBlur);
    if (commit) flush();
    // Releasing capture can synchronously dispatch lostpointercapture.
    drag = null;
    try {
      if (active.target.hasPointerCapture(active.pointerId)) {
        active.target.releasePointerCapture(active.pointerId);
      }
    } catch {}
    document.body.style.removeProperty("cursor");
    document.body.style.removeProperty("user-select");
    if (!commit) return;
    if (active.moved) {
      saveSize(active.size);
    } else {
      // What was on screen, which differs from the saved size after a failed save.
      active.viewport.style.setProperty(DIALOG_SIZE_PROPERTY.width, active.startStyle.width);
      active.viewport.style.setProperty(DIALOG_SIZE_PROPERTY.height, active.startStyle.height);
    }
  };

  const end = (event: PointerEvent<HTMLElement>, usePosition: boolean) => {
    const active = drag;
    if (!active || active.pointerId !== event.pointerId) return;
    event.preventDefault();
    if (usePosition) {
      active.pointerX = event.clientX;
      active.pointerY = event.clientY;
    }
    finish(true);
  };

  return {
    ref: (node: HTMLElement | null) => (node === null ? undefined : () => finish(false)),
    begin(event: PointerEvent<HTMLElement>, handle: ResizeHandle, cursor: string) {
      if (event.button !== 0 || drag) return;
      const target = event.currentTarget;
      const popup = target.parentElement;
      const viewport = findViewport(target);
      if (!popup || !viewport) return;
      try {
        target.setPointerCapture(event.pointerId);
      } catch {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      const onBlur = () => finish(true);
      window.addEventListener("blur", onBlur);
      // The rendered size, not the saved one: a small window shrinks the dialog below it.
      const start = { width: popup.offsetWidth, height: popup.offsetHeight };
      drag = {
        handle,
        target,
        viewport,
        pointerId: event.pointerId,
        startX: event.clientX,
        startY: event.clientY,
        start,
        saved: readSavedSize(),
        startStyle: {
          width: viewport.style.getPropertyValue(DIALOG_SIZE_PROPERTY.width),
          height: viewport.style.getPropertyValue(DIALOG_SIZE_PROPERTY.height),
        },
        pointerX: event.clientX,
        pointerY: event.clientY,
        size: start,
        moved: false,
        frame: null,
        onBlur,
      };
      document.body.style.cursor = cursor;
      document.body.style.userSelect = "none";
    },
    onPointerMove(event: PointerEvent<HTMLElement>) {
      const active = drag;
      if (!active || active.pointerId !== event.pointerId) return;
      event.preventDefault();
      active.pointerX = event.clientX;
      active.pointerY = event.clientY;
      if (active.frame !== null) return;
      active.frame = requestAnimationFrame(() => {
        active.frame = null;
        flush();
      });
    },
    onPointerUp: (event: PointerEvent<HTMLElement>) => end(event, true),
    onPointerCancel: (event: PointerEvent<HTMLElement>) => end(event, false),
    onLostPointerCapture: (event: PointerEvent<HTMLElement>) => end(event, false),
  };
}

function resetSize(event: MouseEvent<HTMLElement>) {
  saveSize(null);
  // A failed save left the dragged size in the DOM, and removing an absent key re-renders nothing.
  const viewport = findViewport(event.currentTarget);
  if (viewport) showSize(viewport, null);
}

/** Atelier fork: edges and corners that resize the project content search dialog. */
export function ContentSearchResizeHandles() {
  // Created once: `ref` must keep its identity, or a re-render mid-drag would abandon the drag.
  const [drag] = useState(createDialogResizeDrag);
  return HANDLES.map(({ handle, cursor, className }) => (
    <div
      aria-hidden="true"
      className={cn("absolute z-20 touch-none max-sm:hidden", className)}
      data-content-search-resize={handle}
      key={handle}
      onDoubleClick={resetSize}
      onLostPointerCapture={drag.onLostPointerCapture}
      onPointerCancel={drag.onPointerCancel}
      onPointerDown={(event) => drag.begin(event, handle, cursor)}
      onPointerMove={drag.onPointerMove}
      onPointerUp={drag.onPointerUp}
      ref={drag.ref}
    />
  ));
}

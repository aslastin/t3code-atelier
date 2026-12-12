import * as Schema from "effect/Schema";
import type { CSSProperties } from "react";

import { useLocalStorage } from "~/hooks/useLocalStorage";

export const CONTENT_SEARCH_DIALOG_SIZE_STORAGE_KEY = "t3code:content-search-dialog-size:v1";

export const DialogSize = Schema.Struct({ width: Schema.Finite, height: Schema.Finite });
export type DialogSize = typeof DialogSize.Type;
export const StoredDialogSize = Schema.NullOr(DialogSize);

export interface DialogSizeBounds {
  readonly min: DialogSize;
  readonly max: DialogSize;
}

export type ResizeHandle = "n" | "s" | "e" | "w" | "ne" | "nw" | "se" | "sw";

/** The command palette's size in rem; the content search never gets smaller. */
const MIN_WIDTH_REM = 36;
const MIN_HEIGHT_REM = 26.25;

/** Mirrors `CommandDialogViewport` at `sm`: 1rem side padding, 10vh bottom, 10vh or the titlebar on top. */
export function resolveDialogSizeBounds(input: {
  readonly viewportWidth: number;
  readonly viewportHeight: number;
  readonly titlebarHeight: number;
  readonly rootFontSize: number;
}): DialogSizeBounds {
  const { viewportWidth, viewportHeight, titlebarHeight, rootFontSize } = input;
  const min = { width: MIN_WIDTH_REM * rootFontSize, height: MIN_HEIGHT_REM * rootFontSize };
  const top = Math.max(0.1 * viewportHeight, titlebarHeight + 0.5 * rootFontSize);
  return {
    min,
    max: {
      width: Math.max(min.width, viewportWidth - 2 * rootFontSize),
      height: Math.max(min.height, 0.9 * viewportHeight - top),
    },
  };
}

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value));

/**
 * The dialog stays centered, so each edge moves by the pointer and the size by twice that.
 * A saved size a small window hides survives on an axis the pointer leaves alone or pushes
 * against the window's limit; only a drag inward from the limit replaces it.
 */
export function resizeDialogSize(
  start: DialogSize,
  saved: DialogSize | null,
  handle: ResizeHandle,
  delta: { readonly x: number; readonly y: number },
  bounds: DialogSizeBounds,
): DialogSize {
  const resizeAxis = (axis: keyof DialogSize, direction: number, offset: number) => {
    const kept = saved?.[axis] ?? start[axis];
    if (direction === 0 || Math.abs(offset) <= 2) return kept;
    const next = clamp(start[axis] + 2 * direction * offset, bounds.min[axis], bounds.max[axis]);
    return next >= bounds.max[axis] ? Math.max(next, kept) : next;
  };
  const x = handle.includes("e") ? 1 : handle.includes("w") ? -1 : 0;
  const y = handle.includes("s") ? 1 : handle.includes("n") ? -1 : 0;
  return {
    width: resizeAxis("width", x, delta.x),
    height: resizeAxis("height", y, delta.y),
  };
}

export const DIALOG_SIZE_PROPERTY = {
  width: "--command-dialog-width",
  height: "--command-dialog-height",
} as const;

/** The minimum stays in rem, so it follows the interface font size. */
export function dialogSizeValue(axis: keyof DialogSize, size: DialogSize | null): string {
  const min = axis === "width" ? MIN_WIDTH_REM : MIN_HEIGHT_REM;
  return `max(${min}rem, ${size?.[axis] ?? 0}px)`;
}

export function contentSearchViewportStyle(size: DialogSize | null): CSSProperties {
  return {
    [DIALOG_SIZE_PROPERTY.width]: dialogSizeValue("width", size),
    [DIALOG_SIZE_PROPERTY.height]: dialogSizeValue("height", size),
  } as CSSProperties;
}

export function useContentSearchDialogSize() {
  return useLocalStorage(CONTENT_SEARCH_DIALOG_SIZE_STORAGE_KEY, null, StoredDialogSize);
}

import type { LineAnnotation, SelectedLineRange } from "@pierre/diffs";
import { COMPOSER_CONTEXT_REVIEW_DIFF_MAX_CHARS } from "@t3tools/contracts";
import { msg } from "gt-react";
import { m, type MessageResolver } from "~/i18n/messages";
import {
  buildFileReviewComment,
  type FileReviewExcerpt,
  type ReviewCommentContext,
} from "~/reviewCommentContext";
import { PREVIEW_PAGE_ROWS } from "./largeTextProtocol";

export interface FileCommentAnnotationEntry {
  id: string;
  kind: "draft" | "comment";
  startLine: number;
  endLine: number;
  text: string;
}

export interface FileCommentAnnotationGroup {
  entries: FileCommentAnnotationEntry[];
}

export type FileCommentLineAnnotation = LineAnnotation<FileCommentAnnotationGroup>;

let fileCommentSequence = 0;

export function nextFileCommentId(): string {
  fileCommentSequence += 1;
  return `file-comment-${Date.now()}-${fileCommentSequence}`;
}

export function normalizeFileCommentRange(range: SelectedLineRange): {
  startLine: number;
  endLine: number;
} {
  return {
    startLine: Math.min(range.start, range.end),
    endLine: Math.max(range.start, range.end),
  };
}

export function readPagedSourceExcerpt(
  range: SelectedLineRange,
  getRows: (page: number) => readonly (readonly string[])[] | undefined,
): FileReviewExcerpt | undefined {
  const { startLine, endLine } = normalizeFileCommentRange(range);
  const lines: string[] = [];
  let length = 0;
  for (let index = startLine - 1; index < endLine; index++) {
    const row = getRows(Math.floor(index / PREVIEW_PAGE_ROWS))?.[index % PREVIEW_PAGE_ROWS];
    if (row?.[0] === undefined) return undefined;
    length += row[0].length + (lines.length ? 1 : 0);
    if (length > COMPOSER_CONTEXT_REVIEW_DIFF_MAX_CHARS) return undefined;
    lines.push(row[0]);
  }
  return { firstLine: startLine, lastLine: endLine, text: lines.join("\n") };
}

export function formatFileCommentRange(
  startLine: number,
  endLine: number,
  resolve: MessageResolver = m,
): string {
  return startLine === endLine
    ? `L${startLine}`
    : resolve(msg`L${{ start: String(startLine) }} to L${{ end: String(endLine) }}`);
}

export function remapFileCommentAnnotations(
  annotations: ReadonlyArray<FileCommentLineAnnotation>,
): FileCommentLineAnnotation[] {
  return annotations.map((annotation) => ({
    ...annotation,
    metadata: {
      entries: annotation.metadata.entries.map((entry) => {
        const lineCount = entry.endLine - entry.startLine;
        return {
          ...entry,
          endLine: annotation.lineNumber,
          startLine: Math.max(1, annotation.lineNumber - lineCount),
        };
      }),
    },
  }));
}

/**
 * Adds the comments the composer still holds on this file to the placed annotations, for a view
 * that opens after they were added. A comment whose lines no longer read as recorded is left
 * out, as in the paged viewer, and so is a quote: a record without text has no comment to show.
 */
export function withPromptCommentAnnotations(
  placed: FileCommentLineAnnotation[],
  promptComments: ReadonlyArray<ReviewCommentContext>,
  file: { filePath: string; contents: string },
): FileCommentLineAnnotation[] {
  const placedIds = new Set(
    placed.flatMap((annotation) => annotation.metadata.entries.map((entry) => entry.id)),
  );
  const missing = promptComments.filter(
    (comment) =>
      !placedIds.has(comment.id) &&
      comment.text.trim().length > 0 &&
      comment.filePath === file.filePath &&
      (comment.sectionId === `file:${comment.filePath}` ||
        comment.sectionId.startsWith("file-sha256:")),
  );
  if (missing.length === 0) return placed;
  const lines = file.contents.split(/\r\n|\r|\n/);
  const byLine = new Map(
    placed.map((annotation) => [annotation.lineNumber, [...annotation.metadata.entries]]),
  );
  let added = false;
  for (const comment of missing) {
    if (
      comment.endIndex >= lines.length ||
      lines.slice(comment.startIndex, comment.endIndex + 1).join("\n") !== comment.diff
    )
      continue;
    const entry: FileCommentAnnotationEntry = {
      id: comment.id,
      kind: "comment",
      startLine: comment.startIndex + 1,
      endLine: comment.endIndex + 1,
      text: comment.text,
    };
    const group = byLine.get(entry.endLine);
    if (group) group.push(entry);
    else byLine.set(entry.endLine, [entry]);
    added = true;
  }
  return added
    ? Array.from(byLine, ([lineNumber, entries]) => ({ lineNumber, metadata: { entries } }))
    : placed;
}

/** Drafts and the comments still in the prompt; sent or removed ones are not shown or re-added. */
/**
 * Rebuilds prompt comments at their remapped lines. The text comes from the prompt record: an
 * editor's undo can hand back annotations that still carry text from before an edit.
 */
export function remappedPromptComments(
  annotations: ReadonlyArray<FileCommentLineAnnotation>,
  promptComments: ReadonlyArray<ReviewCommentContext>,
  file: { filePath: string; contents: string },
): ReviewCommentContext[] {
  const promptById = new Map(promptComments.map((comment) => [comment.id, comment]));
  return annotations.flatMap((annotation) =>
    annotation.metadata.entries.flatMap((entry) => {
      const comment = promptById.get(entry.id);
      if (entry.kind !== "comment" || !comment) return [];
      return [
        buildFileReviewComment({
          id: entry.id,
          filePath: file.filePath,
          startLine: entry.startLine,
          endLine: entry.endLine,
          text: comment.text,
          contents: file.contents,
        }),
      ];
    }),
  );
}

export function promptFileCommentEntries(
  entries: ReadonlyArray<FileCommentAnnotationEntry>,
  promptCommentIds: ReadonlySet<string>,
): FileCommentAnnotationEntry[] {
  return entries.filter((entry) => entry.kind === "draft" || promptCommentIds.has(entry.id));
}

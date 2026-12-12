import type { ScopedThreadRef } from "@t3tools/contracts";
import { DEFAULT_TOKENIZE_MAX_LENGTH } from "@pierre/diffs";
import type { FileOptions } from "@pierre/diffs/react";
import { useGT } from "gt-react";
import { lazy, Suspense, useImperativeHandle, useState, type RefObject } from "react";

import { ChunkedMarkdown } from "./ChunkedMarkdown";
import { withPromptCommentAnnotations } from "./fileCommentAnnotations";
import { FileSurfaceLoading } from "./fileSurfaceChrome";
import { countLineBreaks, useFullFileMarkdown, useFullFileText } from "./fullFileText";
import { nextCommentedSource } from "./LargeFilePreview.logic";
import { FULL_TEXT_MAX_BYTES } from "./largeTextProtocol";
import SourceFilePreview, { type ReadOnlySourceQuoteSelection } from "./ReadOnlySourcePreview";
import { useFileComments, type FileCommentTarget } from "./useFileComments";

const LargeTextViewer = lazy(() => import("./LargeTextViewer"));

/**
 * A file past the 1 MB read, shown like any other file once its full text arrives. Tables, and
 * files too large to hold or lay out, use the worker-backed plain viewer.
 */
export default function LargeFilePreview(props: {
  /** Atelier fork: line comments on the source, highlighted or paged. */
  readonly commentTarget?: FileCommentTarget | undefined;
  readonly src: string;
  readonly isLocalFile?: boolean;
  readonly name: string;
  /** The first megabyte already read. */
  readonly preview: string;
  readonly sizeBytes: number;
  readonly delimiter: "," | "\t" | null;
  /** Renders the file as Markdown resolving links against this workspace; null shows source. */
  readonly markdownCwd: string | null;
  readonly threadRef: ScopedThreadRef;
  readonly workspaceMutationId: string | null;
  readonly copyContents: RefObject<(() => Promise<string>) | null>;
  readonly onRetry: () => void;
  readonly onPostRender?:
    | ((complete: boolean) => FileOptions<unknown, undefined>["onPostRender"])
    | undefined;
  readonly revealLine: number | null;
  readonly revealRequestId: number;
  readonly wordWrap: boolean;
  readonly onQuoteSelection?: (selection: ReadOnlySourceQuoteSelection) => void;
}) {
  const plain = props.delimiter !== null || props.sizeBytes > FULL_TEXT_MAX_BYTES;
  return plain ? <PlainViewer {...props} /> : <FullTextPreview {...props} />;
}

// Pierre keeps every token of a highlighted file in memory: a 320k-line log took about 280 MB.
const HIGHLIGHT_MAX_LINES = DEFAULT_TOKENIZE_MAX_LENGTH;

/** Estimates the whole file's lines from the preview, so highlighting is decided once. */
function estimatedLines(preview: string, sizeBytes: number): number {
  const lines = 1 + countLineBreaks(preview);
  return (lines / Math.max(1, new TextEncoder().encode(preview).length)) * sizeBytes;
}

function FullTextPreview(props: Parameters<typeof LargeFilePreview>[0]) {
  const file = useFullFileText(props.src, props.preview);
  // Deciding from the full text would highlight the preview, then drop it once the file arrives.
  const highlight = estimatedLines(props.preview, props.sizeBytes) <= HIGHLIGHT_MAX_LINES;
  const [draftOpen, setDraftOpen] = useState(false);
  const available = file === "too-large" || file === "failed" ? null : file;
  const { commentTarget } = props;
  // The paged viewer would unmount an open comment form with its text and selected lines, so
  // it takes over once the draft is submitted or cancelled.
  if (available === null && !(draftOpen && commentTarget && props.markdownCwd === null)) {
    return <PlainViewer {...props} />;
  }
  return (
    <>
      <CopyText copyContents={props.copyContents} text={available?.done ? available.text : null} />
      {props.markdownCwd !== null && available !== null ? (
        <MarkdownText {...props} markdownCwd={props.markdownCwd} file={available} />
      ) : commentTarget ? (
        <CommentedSource
          commentTarget={{
            ...commentTarget,
            onDraftChange: (open) => {
              setDraftOpen(open);
              commentTarget.onDraftChange?.(open);
            },
          }}
          src={props.src}
          name={props.name}
          file={available}
          revealRequestId={props.revealRequestId}
          onPostRender={props.onPostRender}
          wordWrap={props.wordWrap}
          tokenizeMaxLength={highlight ? Number.POSITIVE_INFINITY : 0}
          onQuoteSelection={props.onQuoteSelection}
        />
      ) : available === null ? null : (
        <SourceFilePreview
          name={props.name}
          text={available.text}
          onPostRender={props.onPostRender?.(available.done)}
          wordWrap={props.wordWrap}
          tokenizeMaxLength={highlight ? Number.POSITIVE_INFINITY : 0}
          {...(props.onQuoteSelection ? { onQuoteSelection: props.onQuoteSelection } : {})}
        />
      )}
    </>
  );
}

/** Atelier fork: the full text with line comments. */
function CommentedSource(props: {
  readonly commentTarget: FileCommentTarget;
  readonly src: string;
  readonly name: string;
  /** Null once the download failed or passed a cap; an open draft keeps what it shows. */
  readonly file: { readonly text: string; readonly done: boolean } | null;
  readonly revealRequestId: number;
  readonly onPostRender: Parameters<typeof LargeFilePreview>[0]["onPostRender"];
  readonly wordWrap: boolean;
  readonly tokenizeMaxLength: number;
  readonly onQuoteSelection: Parameters<typeof LargeFilePreview>[0]["onQuoteSelection"];
}) {
  // Keep the commented version visible until the user submits or cancels the draft.
  const [source, setSource] = useState({ text: "", done: false, ...props.file, src: props.src });
  const { fileProps, hasOpenCommentForm, retainUnchangedAnnotations, promptComments } =
    useFileComments({
      ...props.commentTarget,
      contents: source.text,
      revealRequestId: props.revealRequestId,
    });
  // A file reopened before its comments were sent: the composer still holds them, so they get
  // their annotations back once the lines they were written on have arrived.
  const { filePath } = props.commentTarget;
  const lineAnnotations = withPromptCommentAnnotations(fileProps.lineAnnotations, promptComments, {
    filePath,
    contents: source.text,
  });
  const next =
    props.file === null
      ? null
      : nextCommentedSource(source, { ...props.file, src: props.src }, hasOpenCommentForm);
  if (next !== null) {
    if (next.compareLines) retainUnchangedAnnotations(source.text, next.source.text);
    setSource(next.source);
  }
  return (
    <SourceFilePreview
      name={props.name}
      text={source.text}
      onPostRender={props.onPostRender?.(source.done)}
      wordWrap={props.wordWrap}
      tokenizeMaxLength={props.tokenizeMaxLength}
      annotations={{ ...fileProps, lineAnnotations }}
      {...(props.onQuoteSelection ? { onQuoteSelection: props.onQuoteSelection } : {})}
    />
  );
}

function MarkdownText(
  props: Parameters<typeof LargeFilePreview>[0] & {
    readonly markdownCwd: string;
    readonly file: { readonly text: string; readonly done: boolean };
  },
) {
  return (
    <ChunkedMarkdown
      {...useFullFileMarkdown(props.src, props.file.text)}
      loading={!props.file.done}
      cwd={props.markdownCwd}
      relativePath={props.name}
      threadRef={props.threadRef}
      workspaceMutationId={props.workspaceMutationId}
    />
  );
}

function CopyText(props: {
  readonly copyContents: RefObject<(() => Promise<string>) | null>;
  readonly text: string | null;
}) {
  const gt = useGT();
  const { text } = props;
  useImperativeHandle(
    props.copyContents,
    () => () =>
      text === null
        ? Promise.reject(new Error(gt`The file is still loading. Try again in a moment.`))
        : Promise.resolve(text),
    [text, gt],
  );
  return null;
}

function PlainViewer(props: Parameters<typeof LargeFilePreview>[0]) {
  return (
    <Suspense fallback={<FileSurfaceLoading />}>
      <LargeTextViewer
        name={props.name}
        commentTarget={props.commentTarget}
        src={props.src}
        {...(props.sizeBytes > 0 ? { sizeBytes: props.sizeBytes } : {})}
        isLocalFile={props.isLocalFile === true}
        copyContents={props.copyContents}
        onRetry={props.onRetry}
        delimiter={props.delimiter}
        revealLine={props.revealLine}
        revealRequestId={props.revealRequestId}
        wordWrap={props.wordWrap}
      />
    </Suspense>
  );
}

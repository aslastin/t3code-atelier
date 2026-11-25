import { msg, T, useGT, useMessages, plural, part } from "gt-react";
import { COMPOSER_CONTEXT_REVIEW_DIFF_MAX_CHARS } from "@t3tools/contracts";
import type { FileReviewExcerpt } from "~/reviewCommentContext";
import { clampContextText } from "~/lib/composerContextRecords";
import { useEffect, useImperativeHandle, useRef, useState, type RefObject } from "react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { toastManager } from "~/components/ui/toast";
import { m } from "~/i18n/messages";
import { useStableCallback } from "~/hooks/useStableCallback";
import { useFormattingLocale } from "~/i18n/I18nProvider";
import { Spinner } from "~/components/ui/spinner";
import { parseDelimitedPreview } from "@t3tools/shared/delimitedPreview";
import { formatAttachmentSize } from "@t3tools/client-runtime/state/attachments";
import { useClientSettings } from "~/hooks/useSettings";
import { FileSurfaceFailure, FileSurfaceLoading, FileSurfaceNotice } from "./fileSurfaceChrome";
import {
  LARGE_TEXT_MAX_BYTES,
  LARGE_TEXT_MAX_COLUMNS,
  PREVIEW_PAGE_ROWS,
  type TextPreviewResult,
} from "./largeTextProtocol";
import { previewFailureText } from "./previewFailureMessages";
import { PagedSourcePreview } from "./PagedSourcePreview";
import type { FileCommentTarget } from "./useFileComments";
import VirtualTablePreview from "./VirtualTablePreview";

const FIRST_SCREEN_BYTES = 16 * 1024;
const PREFIX_WAIT_MS = 1_000;

function firstScreen(text: string, delimiter: "," | "\t" | null, complete: boolean) {
  if (!text || text.includes("\0")) return [];
  const rows = delimiter
    ? parseDelimitedPreview(text, delimiter, {
        maxRows: PREVIEW_PAGE_ROWS * 2 + 1,
        maxColumns: LARGE_TEXT_MAX_COLUMNS + 1,
        maxCellLength: FIRST_SCREEN_BYTES,
        inputComplete: complete,
      }).rows
    : text
        .replace(/\r?\n$|\r$/, "")
        .split(/\r\n|\n|\r/)
        .slice(0, PREVIEW_PAGE_ROWS * 2 + 1)
        .map((line) => [line]);
  // A byte range can end inside a quoted record or a UTF-8 character.
  if (!complete) rows.pop();
  return rows.slice(0, PREVIEW_PAGE_ROWS * 2);
}

type Meta = Extract<TextPreviewResult, { type: "meta" }>;

function firstScreenState(text: string, delimiter: "," | "\t" | null, complete: boolean) {
  const rows = firstScreen(text, delimiter, complete);
  if (!rows.length) return null;
  const widest = rows.reduce((max, row) => Math.max(max, row.length), 1);
  return {
    pages: new Map(
      [0, PREVIEW_PAGE_ROWS]
        .filter((start) => start < rows.length)
        .map((start) => [start / PREVIEW_PAGE_ROWS, rows.slice(start, start + PREVIEW_PAGE_ROWS)]),
    ),
    meta: {
      type: "meta",
      count: rows.length,
      columns: Math.min(LARGE_TEXT_MAX_COLUMNS, widest),
      columnsTruncated: widest > LARGE_TEXT_MAX_COLUMNS,
      complete: false,
    } satisfies Meta as Meta,
  };
}

// Reopening a recent file paints its first screen at once while the worker indexes it again.
const recentFirstScreens = new Map<string, { text: string; complete: boolean }>();

function rememberFirstScreen(src: string, text: string, complete: boolean) {
  recentFirstScreens.delete(src);
  recentFirstScreens.set(src, { text, complete });
  if (recentFirstScreens.size > 32)
    recentFirstScreens.delete(recentFirstScreens.keys().next().value!);
}

export default function LargeTextViewer(props: {
  readonly name: string;
  /** Atelier fork: line comments, for source shown as paged plain text. */
  readonly commentTarget?: FileCommentTarget | undefined;
  readonly src?: string;
  readonly text?: string;
  readonly truncated?: boolean;
  readonly sizeBytes?: number;
  readonly isLocalFile?: boolean;
  readonly onRetry?: () => void;
  readonly copyContents?: RefObject<(() => Promise<string>) | null>;
  readonly delimiter: "," | "\t" | null;
  readonly revealLine?: number | null;
  readonly revealRequestId?: number;
  /** A preview's own wrap toggle; omitted follows the word wrap setting. */
  readonly wordWrap?: boolean;
}) {
  const gt = useGT();
  const locale = useFormattingLocale();
  const countFormat = new Intl.NumberFormat(locale);
  const messages = useMessages();
  const [initial] = useState(() => {
    const cached = props.src === undefined ? undefined : recentFirstScreens.get(props.src);
    return cached ? firstScreenState(cached.text, props.delimiter, cached.complete) : null;
  });
  const [meta, setMeta] = useState<Meta | null>(initial?.meta ?? null);
  const [pages, setPages] = useState(initial?.pages ?? new Map<number, string[][]>());
  const [error, setError] = useState<Extract<TextPreviewResult, { type: "error" }> | null>(null);
  const [loadAnyway, setLoadAnyway] = useState(false);
  const allowLargeFile = props.isLocalFile === true || loadAnyway;
  // Atelier fork: counts source swaps, so an open comment knows which revision it was made on.
  const { src, text, sizeBytes, delimiter } = props;
  const [source, setSource] = useState({ src, text, sizeBytes, delimiter, revision: 0 });
  if (
    source.src !== src ||
    source.text !== text ||
    source.sizeBytes !== sizeBytes ||
    source.delimiter !== delimiter
  ) {
    setSource({ src, text, sizeBytes, delimiter, revision: source.revision + 1 });
  }
  const worker = useRef<Worker | null>(null);
  const excerptId = useRef(0);
  const excerpts = useRef(new Map<number, (result: FileReviewExcerpt | Error) => void>());
  const readExcerpt = useStableCallback(
    (firstLine: number, lastLine: number, ready: (result: FileReviewExcerpt | Error) => void) => {
      const id = ++excerptId.current;
      if (worker.current) {
        excerpts.current.set(id, ready);
        worker.current.postMessage(
          {
            type: "excerpt",
            requestId: id,
            firstLine,
            lastLine,
            maxChars: COMPOSER_CONTEXT_REVIEW_DIFF_MAX_CHARS + 1,
          },
          [],
        );
      } else ready(new Error(m(msg("The file is unavailable."))));
      return () => {
        excerpts.current.delete(id);
      };
    },
  );
  const workerReady = useRef(false);
  const clipboardSession = useRef<{ writing: boolean; staged?: string }>({ writing: false });
  const copyPending = useRef<{
    waitingForIndex: boolean;
    resolve: (text: string) => void;
    reject: (cause: Error) => void;
  } | null>(null);
  const pending = useRef(new Set<number>());
  const defaultWordWrap = useClientSettings((settings) => settings.wordWrap);
  const wordWrap = props.wordWrap ?? defaultWordWrap;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Own the prefix fetch and indexing worker, cancelling requests and pending copies when the source changes or unmounts.
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- A replacement source must discard the previous worker's error and pages.
    setError(null);
    setMeta(null);
    setPages(new Map());
    const controller = new AbortController();
    let indexed = false;
    let prefetched = false;
    const failExcerpts = (cause: Error) => {
      for (const ready of excerpts.current.values()) ready(cause);
      excerpts.current.clear();
    };
    const paintFirstScreen = (text: string, complete: boolean) => {
      if (indexed || controller.signal.aborted) return;
      const screen = firstScreenState(text, props.delimiter, complete);
      if (!screen) return;
      prefetched = true;
      setPages(screen.pages);
      setMeta(screen.meta);
    };
    let workerStarted = false;
    let prefixTimer: ReturnType<typeof setTimeout> | undefined;
    const startWorker = () => {
      clearTimeout(prefixTimer);
      if (workerStarted || controller.signal.aborted) return;
      workerStarted = true;
      const engine = new Worker(new URL("./largeText.worker.ts", import.meta.url), {
        type: "module",
      });
      worker.current = engine;
      engine.addEventListener("message", (event: MessageEvent<TextPreviewResult>) => {
        if (controller.signal.aborted) return;
        const result = event.data;
        if (result.type === "excerpt") {
          excerpts.current.get(result.requestId)?.({
            firstLine: result.firstLine,
            lastLine: result.lastLine,
            text: clampContextText(result.text, COMPOSER_CONTEXT_REVIEW_DIFF_MAX_CHARS),
          });
          excerpts.current.delete(result.requestId);
        } else if (result.type === "copy") {
          copyPending.current?.resolve(result.text);
          copyPending.current = null;
        } else if (result.type === "error") {
          const cause = new Error(previewFailureText(result));
          if (result.operation === "excerpt") {
            excerpts.current.get(result.requestId)?.(cause);
            excerpts.current.delete(result.requestId);
          } else {
            copyPending.current?.reject(cause);
            copyPending.current = null;
            if (result.operation !== "copy") {
              failExcerpts(cause);
              setError(result);
            }
          }
        } else if (result.type === "meta") {
          indexed = true;
          if (result.complete && !workerReady.current) {
            workerReady.current = true;
            if (copyPending.current?.waitingForIndex) engine.postMessage({ type: "copy" }, []);
          }
          if (prefetched) {
            // Keeps the painted first screen until the worker's own pages replace it.
            prefetched = false;
            pending.current.clear();
            for (const index of [0, 1]) {
              if (index * PREVIEW_PAGE_ROWS >= result.count) break;
              pending.current.add(index);
              engine.postMessage({ type: "page", index }, []);
            }
          }
          setMeta(result);
        } else if (result.type === "page") {
          pending.current.delete(result.index);
          setPages((old) => {
            const previous = old.get(result.index);
            if (
              previous?.length === result.rows.length &&
              previous.every(
                (row, index) =>
                  row.length === result.rows[index]!.length &&
                  row.every((cell, column) => cell === result.rows[index]![column]),
              )
            )
              return old;
            const next = new Map(old);
            next.delete(result.index);
            next.set(result.index, result.rows);
            if (next.size > 12) next.delete([...next.keys()].find((key) => key !== 0)!);
            return next;
          });
        }
      });
      engine.addEventListener("error", () => {
        if (controller.signal.aborted) return;
        const stopped = new Error(m(msg("The text viewer stopped.")));
        copyPending.current?.reject(stopped);
        copyPending.current = null;
        failExcerpts(stopped);
        setError({
          type: "error",
          operation: "open",
          message: m(msg("Could not load the text viewer. Close the file and try again.")),
        });
      });
      engine.postMessage(
        {
          type: "open",
          src: props.src,
          text: props.text,
          truncated: props.truncated,
          sizeBytes: props.sizeBytes,
          allowLargeFile,
          delimiter: props.delimiter,
        },
        [],
      );
    };
    const scheduleWorker = () => {
      if (prefetched) requestAnimationFrame(() => requestAnimationFrame(startWorker));
      else startWorker();
    };
    // Only this bounded prefix is parsed on the main thread. Indexing the full
    // file and fetching later pages remain in the worker.
    const cached = props.src === undefined ? undefined : recentFirstScreens.get(props.src);
    if (
      props.sizeBytes === 0 ||
      (!allowLargeFile && (props.sizeBytes ?? 0) > LARGE_TEXT_MAX_BYTES)
    ) {
      startWorker();
    } else if (cached) {
      paintFirstScreen(cached.text, cached.complete);
      scheduleWorker();
    } else if (props.text !== undefined) {
      paintFirstScreen(
        props.text.slice(0, FIRST_SCREEN_BYTES),
        !props.truncated && props.text.length <= FIRST_SCREEN_BYTES,
      );
      scheduleWorker();
    } else if (props.src) {
      const src = props.src;
      // A stalled prefix must neither hold back the worker nor keep its connection busy.
      const prefix = new AbortController();
      controller.signal.addEventListener("abort", () => prefix.abort(), { once: true });
      prefixTimer = setTimeout(() => {
        prefix.abort();
        startWorker();
      }, PREFIX_WAIT_MS);
      void fetch(src, {
        headers: { Range: `bytes=0-${FIRST_SCREEN_BYTES - 1}` },
        cache: "no-store",
        signal: prefix.signal,
      })
        .then(async (response) => {
          if (
            !response.ok ||
            Number(response.headers.get("content-length")) > FIRST_SCREEN_BYTES ||
            response.status !== 206
          ) {
            await response.body?.cancel();
            return;
          }
          const total = Number(response.headers.get("content-range")?.split("/")[1]);
          const text = await response.text();
          rememberFirstScreen(src, text, total <= FIRST_SCREEN_BYTES);
          paintFirstScreen(text, total <= FIRST_SCREEN_BYTES);
        })
        .catch(() => {
          // The worker reports authorization, network and format failures.
        })
        .finally(scheduleWorker);
    } else startWorker();
    return () => {
      controller.abort();
      clearTimeout(prefixTimer);
      copyPending.current?.reject(new Error(m(msg("Preview closed."))));
      copyPending.current = null;
      failExcerpts(new DOMException(m(msg("Preview closed.")), "AbortError"));
      worker.current?.terminate();
      worker.current = null;
      workerReady.current = false;
      clipboardSession.current = { writing: false };
      pending.current.clear();
    };
  }, [props.src, props.text, props.truncated, props.delimiter, props.sizeBytes, allowLargeFile]);
  const readContents = (waitForIndex: boolean) =>
    new Promise<string>((resolve, reject) => {
      if (!worker.current && !waitForIndex) {
        reject(new Error(m(msg("The file is unavailable."))));
        return;
      }
      if (copyPending.current) {
        reject(new Error(m(msg("Another copy is in progress."))));
        return;
      }
      const waitingForIndex = waitForIndex && !workerReady.current;
      copyPending.current = { resolve, reject, waitingForIndex };
      if (!waitingForIndex) worker.current?.postMessage({ type: "copy" }, []);
    });
  useImperativeHandle(props.copyContents, () => () => readContents(false), [readContents]);
  const copyAll = async (clipboard: DataTransfer) => {
    const session = clipboardSession.current;
    const available = props.text ?? session.staged;
    if (available !== undefined) {
      clipboard.setData("text/plain", available);
      delete session.staged;
      return;
    }
    if (session.writing || copyPending.current) {
      toastManager.add({ type: "info", title: m(msg("Another copy is in progress.")) });
      return;
    }

    session.writing = true;
    try {
      const text = readContents(true);
      if (navigator.clipboard?.write && typeof ClipboardItem !== "undefined") {
        // Start the write within the copy gesture while the worker reads the full file.
        const data = text.then((value) => new Blob([value], { type: "text/plain" }));
        void data.catch(() => undefined);
        try {
          await navigator.clipboard.write([new ClipboardItem({ "text/plain": data })]);
          session.writing = false;
          return;
        } catch {
          // A fresh native copy gesture can write the text if this async write is rejected.
        }
      }
      const staged = await text;
      if (clipboardSession.current === session) {
        session.staged = staged;
        toastManager.add({ type: "info", title: gt`File ready to copy. Press Copy again.` });
      }
    } catch (cause) {
      if (clipboardSession.current === session) {
        toastManager.add({
          type: "error",
          title: gt`Could not copy file`,
          description: thrownErrorMessage(cause, m) ?? gt`Try again.`,
        });
      }
    }
    session.writing = false;
  };
  const fallback = error ? (
    <FileSurfaceFailure
      message={previewFailureText(error, messages)}
      onRetry={error.code === "document-too-large" ? undefined : props.onRetry}
      downloadSize={{ src: props.src, sizeBytes: error.sizeBytes }}
      onLoadAnyway={
        error.code === "document-too-large" && !allowLargeFile
          ? () => setLoadAnyway(true)
          : undefined
      }
    />
  ) : !meta || (meta.count > 0 && !pages.has(0)) ? (
    <FileSurfaceLoading />
  ) : null;
  // Atelier fork: commented source stays mounted through a reload or an error, so an open
  // comment keeps its text; every other view swaps in the fallback as before.
  const commentTarget = props.delimiter ? undefined : props.commentTarget;
  if (fallback !== null && commentTarget === undefined) return fallback;
  const shown = fallback === null ? meta : null;
  const header = props.delimiter ? pages.get(0)?.[0] : undefined;
  const rowCount = Math.max(0, (shown?.count ?? 0) - 1);
  const columnCount = shown?.count ? shown.columns : 0;
  const tableProps = {
    name: props.name,
    count: shown?.count ?? 0,
    indexing: shown?.complete !== true,
    onCopyAll: copyAll,
    columns: shown?.columns ?? 1,
    header,
    source: !props.delimiter,
    wrap: wordWrap,
    revealLine: shown?.complete ? (props.revealLine ?? null) : null,
    revealRequestId: props.revealRequestId ?? 0,
    getRows: (page: number) => pages.get(page),
    loadPage: (page: number) => {
      if (pending.current.has(page)) return;
      pending.current.add(page);
      worker.current?.postMessage({ type: "page", index: page });
    },
  };
  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      {shown === null ? (
        fallback
      ) : (
        <div
          className="flex min-h-10 shrink-0 flex-wrap items-center gap-x-1 border-b border-border/60 px-3 py-2 text-xs text-muted-foreground tabular-nums"
          role="status"
        >
          {/* Counts appear once indexing ends; the prefix count alone would understate the file. */}
          {!shown.complete
            ? null
            : props.delimiter
              ? `${gt`${plural(
                  { count: rowCount },
                  {
                    one: part`${{ formatted: countFormat.format(rowCount) }} row`,
                    other: part`${{ formatted: countFormat.format(rowCount) }} rows`,
                  },
                )}`} · ${gt`${plural(
                  { count: columnCount },
                  {
                    one: part`${{ formatted: countFormat.format(columnCount) }} column`,
                    other: part`${{ formatted: countFormat.format(columnCount) }} columns`,
                  },
                )}`}`
              : gt`${plural(
                  { count: shown.count },
                  {
                    one: part`${{ formatted: countFormat.format(shown.count) }} line`,
                    other: part`${{ formatted: countFormat.format(shown.count) }} lines`,
                  },
                )}`}
          {shown.complete && shown.sizeBytes !== undefined
            ? ` · ${shown.sizeBytes === 0 ? gt`0 bytes` : formatAttachmentSize(shown.sizeBytes, messages, locale)}`
            : null}
        </div>
      )}
      {shown !== null && !shown.complete ? (
        <div className="pointer-events-none absolute right-4 bottom-3 z-20">
          <Spinner size="md" tone="muted" />
        </div>
      ) : null}
      {shown?.columnsTruncated ? (
        <FileSurfaceNotice>
          <T>Showing the first 1,024 columns. Source and Save retain every column.</T>
        </FileSurfaceNotice>
      ) : null}
      {commentTarget ? (
        <PagedSourcePreview
          {...tableProps}
          commentTarget={commentTarget}
          indexed={shown?.complete === true}
          sourceRevision={source.revision}
          readExcerpt={readExcerpt}
        />
      ) : shown !== null && shown.count > 0 ? (
        <VirtualTablePreview {...tableProps} />
      ) : null}
      {shown?.count === 0 ? (
        <div className="flex flex-1 items-center justify-center p-6 text-xs text-muted-foreground">
          <T>This file is empty.</T>
        </div>
      ) : null}
    </div>
  );
}

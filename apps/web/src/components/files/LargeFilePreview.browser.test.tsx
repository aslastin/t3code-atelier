// oxlint-disable t3code/no-mock-soup-in-tests -- Atelier fork test, cleaned up in #200.
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { cdp, userEvent } from "vite-plus/test/browser";
import "~/index.css";

import { act, render } from "../../../test/render";
import { useComposerDraftStore } from "~/composerDraftStore";
import { buildFileReviewComment } from "~/reviewCommentContext";

import type { FullFileText } from "./fullFileText";

const download = vi.hoisted(() => ({
  file: "failed" as FullFileText,
  listeners: new Set<() => void>(),
}));

// The download is driven by the test; the real one fetches the asset URL.
vi.mock("./fullFileText", async () => {
  const { useSyncExternalStore } = await import("react");
  return {
    countLineBreaks: (text: string) => text.split("\n").length - 1,
    useFullFileMarkdown: () => ({}),
    useFullFileText: () =>
      useSyncExternalStore(
        (listener) => {
          download.listeners.add(listener);
          return () => download.listeners.delete(listener);
        },
        () => download.file,
      ),
  };
});
// The pool starts its workers before showing any code, which can outlast a cold CI browser.
vi.mock(import("~/components/DiffWorkerPoolProvider"), () => ({
  DiffWorkerPoolProvider: ({ children }: { children?: ReactNode }) => <>{children}</>,
}));

import LargeFilePreview from "./LargeFilePreview";

const text = "first\nsecond\nthird\nfourth\n";
const environmentId = EnvironmentId.make("env");
const threadRef = { environmentId, threadId: ThreadId.make("large-file-comments") };

function setup(): Disposable {
  const reset = () => useComposerDraftStore.setState(useComposerDraftStore.getInitialState(), true);
  reset();
  download.file = { text, done: false };
  download.listeners.clear();
  return { [Symbol.dispose]: reset };
}

const preview = () => (
  <div style={{ display: "flex", flexDirection: "column", height: 400, width: 560 }}>
    <LargeFilePreview
      commentTarget={{ environmentId, filePath: "big.txt", composerDraftTarget: threadRef }}
      src="/big.txt?rev=1"
      name="big.txt"
      preview={text}
      sizeBytes={text.length}
      delimiter={null}
      markdownCwd={null}
      threadRef={threadRef}
      workspaceMutationId={null}
      copyContents={{ current: null }}
      onRetry={() => {}}
      revealLine={null}
      revealRequestId={0}
      wordWrap={false}
    />
  </div>
);

describe("large file comments", () => {
  it("keeps an open comment and its text when the download fails under it", async () => {
    using _state = setup();
    await using screen = await render(preview());
    const number = (line: number) =>
      screen.container
        .querySelector("diffs-container")
        ?.shadowRoot?.querySelector<HTMLElement>(`[data-column-number="${line}"]`);
    await vi.waitFor(() => expect(number(2)).toBeInstanceOf(HTMLElement));
    const frame = window.frameElement?.getBoundingClientRect();
    const rect = number(2)!.getBoundingClientRect();
    for (const type of ["mousePressed", "mouseReleased"] as const) {
      await cdp().send("Input.dispatchMouseEvent", {
        type,
        x: rect.right - 4 + (frame?.left ?? 0),
        y: rect.top + rect.height / 2 + (frame?.top ?? 0),
        button: "left",
        buttons: type === "mouseReleased" ? 0 : 1,
        clickCount: 1,
      });
    }
    const draft = screen.getByRole("textbox", { name: "Comment on lines L2", exact: true });
    await userEvent.fill(draft, "Keep this");

    await act(() => {
      download.file = "failed";
      for (const listener of download.listeners) listener();
    });

    await expect.element(draft).toHaveValue("Keep this");
    await userEvent.click(screen.getByRole("button", { name: "Comment", exact: true }));
    expect(
      useComposerDraftStore
        .getState()
        .getComposerDraft(threadRef)
        ?.reviewComments.map(({ rangeLabel, text, diff }) => ({ rangeLabel, text, diff })),
    ).toEqual([{ rangeLabel: "L2", text: "Keep this", diff: "second" }]);
  });

  it("shows a comment the composer still holds when the file is opened again", async () => {
    using _state = setup();
    const held = (id: string, line: number, contents: string) =>
      useComposerDraftStore.getState().addReviewComment(
        threadRef,
        buildFileReviewComment({
          id,
          filePath: "big.txt",
          startLine: line,
          endLine: line,
          text: `Note on line ${line}`,
          contents,
        }),
      );
    held("still-there", 3, text);
    held("lines-changed", 1, "another first line\n");
    await using screen = await render(preview());

    await expect.element(screen.getByText("Note on line 3", { exact: true })).toBeVisible();
    await expect
      .element(screen.getByText("Note on line 1", { exact: true }))
      .not.toBeInTheDocument();
    await expect.element(screen.getByRole("button", { name: "Edit comment" })).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Delete comment" }));
    expect(
      useComposerDraftStore
        .getState()
        .getComposerDraft(threadRef)
        ?.reviewComments.map((comment) => comment.id),
    ).toEqual(["lines-changed"]);
  });
});

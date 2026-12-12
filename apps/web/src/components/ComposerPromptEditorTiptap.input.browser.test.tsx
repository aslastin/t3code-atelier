import type { ComposerFileAttachment } from "../composerDraftStore";
import { formatInlineContextReference } from "../lib/composerContextReferences";
import { fileContextReference } from "../lib/composerContextRecords";
import {
  reconcileAttachmentContextReferences,
  type RetainedContextPayloads,
  useRetainedContextPayloads,
} from "./chat/composerContextUndo";
import {
  clearAllComposerDraftHistory,
  forgetComposerDraftEditorState,
  getOrCreateComposerDraftPayloads,
} from "./chat/composerDraftHistory";

import { type ServerProviderSkill } from "@t3tools/contracts";
import type { Editor } from "@tiptap/core";
import { closeHistory } from "@tiptap/pm/history";
import { TextSelection } from "@tiptap/pm/state";
import { createElement, createRef, useEffect, useState } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";
import { act, fakeTimers, render } from "../../test/render";

import { serializeEditorDoc } from "~/composer-rich-text-doc";
import { isMacPlatform } from "~/lib/utils";
import { registerCommands } from "~/shortcuts/dispatcher";
import {
  ComposerPromptEditorTiptap as ComposerPromptEditor,
  type ComposerPromptEditorHandle,
  type ComposerPromptEditorProps,
} from "./ComposerPromptEditorTiptap";

vi.mock(import("../state/server"), async (original) => {
  const { Atom } = await import("effect/reactivity");
  const { compileResolvedKeybindingsConfig, DEFAULT_KEYBINDINGS } =
    await import("@t3tools/shared/keybindings");
  return {
    ...(await original()),
    primaryServerKeybindingsAtom: Atom.make(
      compileResolvedKeybindingsConfig([
        ...DEFAULT_KEYBINDINGS,
        { key: "mod+arrowup", command: "thread.previous" },
        { key: "mod+arrowdown", command: "thread.next" },
      ]),
    ),
  };
});

const babysit: ServerProviderSkill = {
  name: "babysit",
  path: "/skills/babysit/SKILL.md",
  enabled: true,
};

function Composer({
  value,
  richTextEnabled,
  skills,
  onChange,
  onCommandKeyDown = () => false,
  importContextFragment,
  literalText = false,
  disabled = false,
  editorRef = createRef<ComposerPromptEditorHandle>(),
  placeholder = "",
  placeholderSuffix,
}: {
  value: string;
  richTextEnabled: boolean;
  skills: ReadonlyArray<ServerProviderSkill>;
  onChange?: ComposerPromptEditorProps["onChange"] | undefined;
  onCommandKeyDown?: ComposerPromptEditorProps["onCommandKeyDown"] | undefined;
  importContextFragment?: ComposerPromptEditorProps["importContextFragment"];
  literalText?: boolean;
  disabled?: boolean;
  editorRef?: ComposerPromptEditorProps["editorRef"];
  placeholder?: string;
  placeholderSuffix?: ComposerPromptEditorProps["placeholderSuffix"];
}) {
  const [prompt, setPrompt] = useState({ value, cursor: value.length });
  return (
    <ComposerPromptEditor
      editorRef={editorRef}
      value={prompt.value}
      cursor={prompt.cursor}
      richTextEnabled={richTextEnabled}
      contextRecords={new Map()}
      skills={skills}
      disabled={disabled}
      placeholder={placeholder}
      placeholderSuffix={placeholderSuffix}
      onChange={(...args) => {
        setPrompt({ value: args[0], cursor: args[1] });
        onChange?.(...args);
      }}
      onPaste={() => {}}
      onCommandKeyDown={onCommandKeyDown}
      importContextFragment={importContextFragment}
      literalText={literalText}
    />
  );
}

function composer(
  value: string,
  richTextEnabled = true,
  skills: ReadonlyArray<ServerProviderSkill> = [],
  onChange?: ComposerPromptEditorProps["onChange"],
  onCommandKeyDown?: ComposerPromptEditorProps["onCommandKeyDown"],
) {
  return (
    <Composer
      value={value}
      richTextEnabled={richTextEnabled}
      skills={skills}
      onChange={onChange}
      onCommandKeyDown={onCommandKeyDown}
    />
  );
}

function editorIn(container: HTMLElement) {
  const element = container.querySelector<HTMLElement & { editor: Editor }>(".tiptap");
  if (!element) throw new Error("Composer did not mount");
  return element.editor;
}

async function mountEditor(...props: Parameters<typeof composer>) {
  await using stack = new AsyncDisposableStack();
  const screen = stack.use(await render(composer(...props)));
  const editor = editorIn(screen.container);
  const environment = stack.move();
  return Object.assign(screen, {
    [Symbol.asyncDispose]: () => environment.disposeAsync(),
    editor,
    /** Rerenders the same composer with new props, as a parent would. */
    update: async (...next: Parameters<typeof composer>) => {
      await screen.rerender(composer(...next));
      return editorIn(screen.container);
    },
  });
}

async function replaceDomText(editor: Editor, text: string, isComposing = false) {
  await act(async () => {
    const node = editor.view.dom.querySelector("p")?.firstChild;
    if (!(node instanceof Text)) throw new Error("Composition text is missing");
    node.data = text;
    window.getSelection()?.collapse(node, text.length);
    if (isComposing) {
      editor.view.dom.dispatchEvent(new CompositionEvent("compositionupdate", { data: text }));
    }
    editor.view.dom.dispatchEvent(
      new InputEvent("input", {
        inputType: isComposing ? "insertCompositionText" : "insertText",
        data: text,
        isComposing,
      }),
    );
  });
}

function typeText(editor: Editor, from: number, to: number, text: string) {
  const insert = () => editor.state.tr.insertText(text, from, to);
  if (
    !editor.view.someProp("handleTextInput", (handler) =>
      handler(editor.view, from, to, text, insert),
    )
  ) {
    editor.view.dispatch(insert());
  }
}

function textWithMark(editor: Editor, name: string) {
  const text: string[] = [];
  editor.state.doc.descendants((node) => {
    if (node.isText && node.marks.some((mark) => mark.type.name === name)) {
      text.push(node.textContent);
    }
  });
  return text;
}

it.each([{ value: "clean _build and node", code: [] }])(
  "keeps a typed underscore literal after $value",
  async ({ value, code }) => {
    await using screen = await mountEditor(value);
    const { editor } = screen;
    await act(async () => {
      editor.commands.focus("end");
      const { from, to } = editor.state.selection;
      typeText(editor, from, to, "_");
    });
    expect(serializeEditorDoc(editor.state.doc).value).toBe(`${value}_`);
    expect(textWithMark(editor, "italic")).toEqual([]);
    expect(textWithMark(editor, "code")).toEqual(code);
  },
);

it.each([{ mark: "italic", key: "i", marker: "*" }])(
  "toggles $mark with Mod+$key at a collapsed cursor",
  async ({ mark, key, marker }) => {
    await using screen = await mountEditor("ship it");
    const { editor } = screen;
    const mod = isMacPlatform(navigator.platform) ? "Meta" : "Control";
    const chord = `{${mod}>}${key}{/${mod}}`;
    await act(async () => {
      editor.commands.focus("end");
    });
    await vi.waitFor(() => expect(document.activeElement).toBe(editor.view.dom));
    await userEvent.keyboard(" ");
    await userEvent.keyboard(chord);
    await userEvent.keyboard("now");
    await userEvent.keyboard(chord);
    await userEvent.keyboard(" done");
    await vi.waitFor(() =>
      expect(serializeEditorDoc(editor.state.doc).value).toBe(`ship it ${marker}now${marker} done`),
    );
    expect(textWithMark(editor, mark)).toEqual(["now"]);
  },
);

it.each([
  ["a software keyboard", "Unidentified", ""],
  ["a hardware keyboard", "Enter", "Enter"],
])("gives ProseMirror's replayed Enter the key code of %s's real keydown", async (_, key, code) => {
  const seen: string[] = [];
  await using screen = await mountEditor("first", true, [], undefined, (commandKey, event) => {
    if (commandKey === "Enter") seen.push(event.code);
    return true;
  });
  const { view } = screen.editor;
  // Chrome on Android: ProseMirror ignores the real keydown and replays Enter from the DOM change.
  const replayed = Object.assign(new Event("keydown", { bubbles: true, cancelable: true }), {
    key: "Enter",
    code: "Enter",
    keyCode: 13,
  });

  await act(async () => {
    view.dom.dispatchEvent(new KeyboardEvent("keydown", { key, code, bubbles: true }));
    view.someProp("handleKeyDown", (handler) => handler(view, replayed as KeyboardEvent));
  });

  expect(seen.at(-1)).toBe(code);
});

it.each([["e", false, false]])(
  "leaves Mod+%s to an app command bound to it instead of formatting (composer command: %s, declined capture command: %s)",
  async (key, composerClaimsKey, declinedCapture) => {
    const openUsage = vi.fn((event: KeyboardEvent) => {
      if (declinedCapture) return false;
      event.preventDefault();
    });
    using _commands = {
      [Symbol.dispose]: registerCommands(
        { "usage.open": openUsage },
        {
          keybindings: () => [
            {
              command: "usage.open",
              shortcut: {
                key,
                metaKey: false,
                ctrlKey: false,
                shiftKey: false,
                altKey: false,
                modKey: true,
              },
            },
          ],
          capture: declinedCapture,
        },
      ),
    };
    const composerCommand = vi.fn(() => composerClaimsKey);
    await using screen = await mountEditor("word", true, [], undefined, composerCommand);
    const { editor } = screen;
    await act(async () => {
      editor.commands.focus();
      editor.commands.setTextSelection({ from: 1, to: 5 });
    });
    await vi.waitFor(() => expect(document.activeElement).toBe(editor.view.dom));
    const modifier = isMacPlatform(navigator.platform) ? "Meta" : "Control";
    await userEvent.keyboard(`{${modifier}>}${key}{/${modifier}}`);
    expect(composerCommand).toHaveBeenCalled();
    expect(openUsage).toHaveBeenCalledTimes(composerClaimsKey ? 0 : 1);
    expect(serializeEditorDoc(editor.state.doc).value).toBe(declinedCapture ? "`word`" : "word");
  },
);

it.each([true])(
  "composes an umlaut without wrapping the preedit text (rich text: %s)",
  async (richTextEnabled) => {
    // The middle dot stands in for the provisional text shown by the Compose key.
    await using screen = await mountEditor("·", richTextEnabled);
    const { editor } = screen;
    await act(async () => {
      editor.view.focus();
      editor.view.dom.dispatchEvent(new CompositionEvent("compositionstart"));
    });
    await replaceDomText(editor, '"', true);
    expect(serializeEditorDoc(editor.state.doc).value).toBe('"');
    await replaceDomText(editor, "ö", true);
    await act(async () => {
      editor.view.dom.dispatchEvent(new CompositionEvent("compositionend", { data: "ö" }));
    });
    expect(serializeEditorDoc(editor.state.doc).value).toBe("ö");
  },
);

it.each([{ richText: true, composing: false, text: "*", expected: "*word*" }])(
  "replaces or surrounds selected text: %j",
  async ({ richText, composing, text, expected }) => {
    await using screen = await mountEditor("word", richText);
    const { editor } = screen;
    await act(async () => {
      editor.commands.setTextSelection({ from: 1, to: 5 });
      if (composing) editor.view.dom.dispatchEvent(new CompositionEvent("compositionstart"));
      typeText(editor, 1, 5, text);
    });
    await vi.waitFor(() => expect(serializeEditorDoc(editor.state.doc).value).toBe(expected));
  },
);

it.each(["Check why __init__ is called twice"])(
  "restores the typed underscores of the draft %j",
  async (value) => {
    await using screen = await mountEditor(value);
    expect(screen.editor.state.doc.textContent).toBe(value);
  },
);

it("keeps unknown dollar names editable when restoring and pasting a draft", async () => {
  const value = "echo $HOME $PATH $anything $notaskill $20 $20k $babysit ";
  await using screen = await mountEditor(value, true, [babysit]);
  const { editor } = screen;
  expect(editor.state.doc.textContent).toBe(value.replace("$babysit", ""));
  expect(serializeEditorDoc(editor.state.doc).value).toBe(value);
  await act(async () => {
    editor.commands.setTextSelection("echo $HO".length + 1);
    editor.commands.insertContent("X");
  });
  expect(serializeEditorDoc(editor.state.doc).value).toBe(value.replace("$HOME", "$HOXME"));
  await act(async () => {
    editor.commands.selectAll();
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", value);
    editor.view.dom.dispatchEvent(new ClipboardEvent("paste", { clipboardData, cancelable: true }));
  });
  expect(editor.state.doc.textContent).toBe(value.replace("$babysit", ""));
  expect(serializeEditorDoc(editor.state.doc).value).toBe(value);
});

// regression: #25180 Tiptap's paste rules styled the pasted text a second time
it.each([
  "Read https://example.com/_handle_/status/1 and open src/__test__.tsx",
  "signal = (7 * 2**3 * 5)**4",
])("sends pasted %s as pasted", async (pasted) => {
  await using screen = await mountEditor("");
  const { editor } = screen;
  await act(async () => {
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", pasted);
    editor.view.dom.dispatchEvent(new ClipboardEvent("paste", { clipboardData, cancelable: true }));
  });
  expect(serializeEditorDoc(editor.state.doc).value).toBe(pasted);
});

// Pasted lines land as if typed: the first continues the caret's line, the last runs into the text after it.
it.each([{ value: "before after", caret: "before ".length, expected: "before foo\nbarafter" }])(
  "pastes two lines into $value at $caret",
  async ({ value, caret, expected }) => {
    await using screen = await mountEditor(value);
    const { editor } = screen;
    await act(async () => {
      editor.commands.setTextSelection(caret + 1);
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", "foo\nbar");
      editor.view.dom.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, cancelable: true }),
      );
    });
    expect(serializeEditorDoc(editor.state.doc).value).toBe(expected);
    await act(async () => {
      const { from, to } = editor.state.selection;
      typeText(editor, from, to, "!");
    });
    expect(serializeEditorDoc(editor.state.doc).value).toBe(expected.replace("bar", "bar!"));
  },
);

// regression: #31079 paste rules restyled dropped text, and dropped Markdown skipped the composer's parser
it.each([["a **bold** and *soft* word", "a bold and soft word"]])(
  "drops %s like a paste",
  async (dropped, shown) => {
    await using screen = await mountEditor("");
    const { editor } = screen;
    await act(async () => {
      const dataTransfer = new DataTransfer();
      dataTransfer.setData("text/plain", dropped);
      const { left, top } = editor.view.coordsAtPos(1);
      editor.view.dom.dispatchEvent(
        new DragEvent("drop", {
          dataTransfer,
          clientX: left,
          clientY: top + 1,
          bubbles: true,
          cancelable: true,
        }),
      );
    });
    expect(serializeEditorDoc(editor.state.doc).value).toBe(dropped);
    expect(editor.state.doc.textContent).toBe(shown);
    expect(editor.view.hasFocus()).toBe(true);
  },
);

it("keeps a pasted web link beside an imported thread chip", async () => {
  await using screen = await render(
    <Composer
      value=""
      richTextEnabled
      skills={[]}
      importContextFragment={(fragment) =>
        new Map(fragment.records.map((record) => [record.contextId, record.contextId]))
      }
    />,
  );
  const editor = editorIn(screen.container);
  await act(async () => {
    const clipboardData = new DataTransfer();
    const thread = "https://app.t3.codes/threads/env-1/thread-1";
    clipboardData.setData("text/plain", `${thread} and Setup guide`);
    clipboardData.setData(
      "text/html",
      `<p>${thread} and <a href="https://example.com/setup">Setup guide</a></p>`,
    );
    editor.view.dom.dispatchEvent(new ClipboardEvent("paste", { clipboardData, cancelable: true }));
  });
  expect(serializeEditorDoc(editor.state.doc).value).toMatch(
    /^\[Thread\]\(t3-context:\/\/v1\/thread\/[^)]+\) and \[Setup guide\]\(https:\/\/example\.com\/setup\)$/,
  );
});

async function focusAt(editor: Editor, position: number | "end") {
  // ProseMirror rewrites the DOM caret 20ms after focus. Run that now, or it
  // can undo the first key before ProseMirror reads the native move.
  using _timers = fakeTimers();
  await act(async () => {
    editor.commands.focus(position);
  });
  await vi.waitFor(() => expect(document.activeElement).toBe(editor.view.dom));
  vi.runOnlyPendingTimers();
}

describe("Markdown markers around styled text", () => {
  it.each([
    {
      name: "deleting the opening markers removes bold",
      value: "**bold** after",
      caret: 1,
      keys: "{Delete}{Delete}",
      expected: "bold** after",
      marks: {},
    },
    {
      name: "turning ** into * makes it italic",
      value: "**bold** after",
      caret: 1,
      keys: "{Delete}{ArrowRight}{ArrowRight}{ArrowRight}{ArrowRight}{ArrowRight}{Delete}",
      expected: "*bold* after",
      marks: { italic: ["bold"] },
    },
    {
      name: "backspacing from the closing edge keeps italic",
      value: "**bold** after",
      caret: 1,
      keys: async (editor: Editor) => {
        await userEvent.keyboard("{Delete}");
        await vi.waitFor(() => expect(editor.state.doc.textContent).toBe("*bold** after"));
        for (let position = 2; position <= 8; position += 1) {
          await userEvent.keyboard("{ArrowRight}");
          await vi.waitFor(() => expect(editor.state.selection.from).toBe(position));
        }
        await userEvent.keyboard("{Backspace}");
        await vi.waitFor(() =>
          expect(serializeEditorDoc(editor.state.doc).value).toBe("*bold* after"),
        );
      },
      expected: "*bold* after",
      marks: { italic: ["bold"] },
    },
    {
      name: "retyping deleted closing markers restores bold",
      value: "**bold** after",
      caret: 3,
      keys: "{ArrowRight}{ArrowRight}{Delete}{Delete}**",
      expected: "**bold** after",
      marks: { bold: ["bold"] },
    },
    {
      name: "deleting a backtick removes inline code",
      value: "`code` after",
      caret: 1,
      keys: "{Delete}",
      expected: "code` after",
      marks: {},
    },
    {
      name: "a line break inside bold keeps both halves bold",
      value: "**bold** after",
      caret: 3,
      keys: "{Shift>}{Enter}{/Shift}",
      expected: "**bo**\n**ld** after",
      marks: { bold: ["bo", "ld"] },
    },
    {
      name: "a line break after typed inline code leaves the next line plain",
      value: "",
      caret: 1,
      keys: "`Test`{Shift>}{Enter}{/Shift}f",
      expected: "`Test`\nf",
      marks: { code: ["Test"] },
    },
    {
      name: "a line break after typed bold leaves the next line plain",
      value: "",
      caret: 1,
      keys: "**Test**{Shift>}{Enter}{/Shift}f",
      expected: "**Test**\nf",
      marks: { bold: ["Test"] },
    },
    {
      name: "bold turned on after typed bold carries across a line break",
      value: "",
      caret: 1,
      keys: `**Test**${isMacPlatform(navigator.platform) ? "{Meta>}b{/Meta}" : "{Control>}b{/Control}"}{Shift>}{Enter}{/Shift}f`,
      expected: "**Test**\n**f**",
      // The caret beside f shows it as source.
      marks: { bold: ["Test"] },
    },
    {
      name: "splitting a list item inside bold keeps both halves bold",
      value: "- **bold** after",
      caret: 5,
      keys: "{Enter}",
      expected: "- **bo**\n- **ld** after",
      marks: { bold: ["bo", "ld"] },
    },
  ])("edits the markers as text: $name", async ({ value, caret, keys, expected, marks }) => {
    await using screen = await mountEditor(value);
    const { editor } = screen;
    // Position 1 is the start of the styled word; 3 is two characters into it (5 in a list item).
    await focusAt(editor, caret);
    if (typeof keys === "string") await userEvent.keyboard(keys);
    else await keys(editor);
    await userEvent.keyboard("{End}");
    await vi.waitFor(() => expect(serializeEditorDoc(editor.state.doc).value).toBe(expected));
    for (const name of ["bold", "italic", "code"] as const) {
      expect(textWithMark(editor, name)).toEqual(marks[name as keyof typeof marks] ?? []);
    }
  });

  it("shows nested formatting as Markdown and restores it when the caret leaves", async () => {
    const value = "**a *b* c** d";
    await using screen = await mountEditor(value);
    const { editor } = screen;
    await focusAt(editor, "a b".length + 1);
    expect(editor.state.doc.textContent).toBe(value);
    expect(textWithMark(editor, "bold")).toEqual([]);
    await userEvent.keyboard("{End}");
    await vi.waitFor(() => expect(editor.state.doc.textContent).toBe("a b c d"));
    expect(textWithMark(editor, "bold")).toEqual(["a ", "b", " c"]);
    expect(textWithMark(editor, "italic")).toEqual(["b"]);
    expect(serializeEditorDoc(editor.state.doc).value).toBe(value);
  });
});

const file = {
  type: "file",
  id: "file-1",
  name: "notes.txt",
  mimeType: "text/plain",
  sizeBytes: 5,
  file: new File(["notes"], "notes.txt", { type: "text/plain" }),
} satisfies ComposerFileAttachment;

describe("composer context undo lifetime", () => {
  async function mountComposer(destinationValue = "", disabled = false, richTextEnabled = false) {
    const initialValue = `Draft A ${formatInlineContextReference(fileContextReference(file))}`;
    const editorRef = createRef<ComposerPromptEditorHandle>();
    let current: { value: string; files: ComposerFileAttachment[] };
    let retained: RetainedContextPayloads;
    let setExternalDraft:
      | ((key: string, next: { value: string; files: ComposerFileAttachment[] }) => void)
      | null = null;

    function Composer({
      targetKey,
      mountKey,
    }: {
      targetKey: string;
      mountKey?: string | undefined;
    }) {
      const [drafts, setDrafts] = useState<
        Record<string, { value: string; files: ComposerFileAttachment[] }>
      >({
        a: { value: initialValue, files: [file] },
        b: { value: destinationValue, files: [] },
      });
      const payloads = useRetainedContextPayloads(targetKey);
      const draft = drafts[targetKey]!;
      useEffect(() => {
        current = draft;
        retained = payloads;
        setExternalDraft = (key, next) =>
          setDrafts((previous) => ({
            ...previous,
            [key]: next,
          }));
      });
      const editorProps = {
        draftKey: targetKey,
        editorRef,
        richTextEnabled,
        value: draft.value,
        cursor: 0,
        contextRecords: new Map(
          draft.files.map((entry) => [
            fileContextReference(entry).contextId,
            { kind: "file" as const, record: entry },
          ]),
        ),
        skills: [],
        disabled,
        placeholder: "",
        onChange: (value, _cursor, _expandedCursor, _adjacent, contextIds) => {
          const changes = reconcileAttachmentContextReferences({
            referencedContextIds: new Set(contextIds),
            files: draft.files,
            images: [],
            previewAnnotations: [],
            retained: payloads,
          });
          setDrafts((previous) => ({
            ...previous,
            [targetKey]: {
              value,
              files: [
                ...draft.files.filter((entry) => !changes.filesToRemove.includes(entry.id)),
                ...changes.filesToRestore,
              ],
            },
          }));
        },
        onPaste: () => {},
      } satisfies ComposerPromptEditorProps;
      // A new key remounts the composer, as moving between a new-thread draft and a thread does.
      return createElement(ComposerPromptEditor, { ...editorProps, key: mountKey });
    }

    await using stack = new AsyncDisposableStack();
    stack.defer(() => clearAllComposerDraftHistory());
    const screen = stack.use(await render(createElement(Composer, { targetKey: "a" })));
    const editor = () => editorIn(screen.container);
    const environment = stack.move();
    return Object.assign(screen, {
      [Symbol.asyncDispose]: () => environment.disposeAsync(),
      initialValue,
      show: (targetKey: string, mountKey?: string) =>
        screen.rerender(createElement(Composer, { targetKey, mountKey })),
      setExternalDraft: async (
        key: string,
        next: { value: string; files: ComposerFileAttachment[] },
      ) => {
        await act(async () => {
          setExternalDraft?.(key, next);
        });
      },
      editor,
      draft: () => current,
      retained: () => retained,
      deleteDraft: async () => {
        await act(async () => {
          const currentEditor = editor();
          currentEditor.view.dispatch(
            currentEditor.state.tr.delete(1, currentEditor.state.doc.content.size - 1),
          );
        });
      },
      insertText: async (text: string) => {
        await act(async () => {
          const currentEditor = editor();
          const end = currentEditor.state.doc.content.size - 1;
          currentEditor.view.dispatch(currentEditor.state.tr.insertText(text, end));
        });
      },
      undo: async () => {
        await act(async () => {
          editor().commands.undo();
        });
      },
      redo: async () => {
        await act(async () => {
          editor().commands.redo();
        });
      },
    });
  }

  it("restores a deleted chip and its file bytes on same-draft undo, including after the store clears the draft and other drafts fill the cache", async () => {
    await using composer = await mountComposer();
    await composer.deleteDraft();
    expect(composer.draft()).toEqual({ value: "", files: [] });
    const retained = composer.retained();
    expect(retained.files.get(fileContextReference(file).contextId)?.file).toBe(file.file);

    await composer.show("a");
    await composer.undo();
    expect(serializeEditorDoc(composer.editor().state.doc).value).toBe(composer.initialValue);
    expect(composer.draft()).toEqual({ value: composer.initialValue, files: [file] });
    expect(composer.draft().files[0]?.file).toBe(file.file);

    // Sending clears the draft in the store while this editor keeps its undo history.
    await composer.deleteDraft();
    forgetComposerDraftEditorState("a");
    // Drafts edited in other windows fill the shared cache past its limit meanwhile.
    for (let index = 0; index < 21; index += 1) {
      getOrCreateComposerDraftPayloads(
        `other-${index}`,
        () => new Set(),
        () => {},
      );
    }
    await composer.undo();
    expect(composer.draft()).toEqual({ value: composer.initialValue, files: [file] });
    expect(composer.draft().files[0]?.file).toBe(file.file);
  });

  it("isolates undo in another chat and restores the original chat's undo, redo, and deleted chip after returning", async () => {
    await using composer = await mountComposer("Draft B");
    await composer.deleteDraft();
    expect(composer.draft()).toEqual({ value: "", files: [] });
    const retainedA = composer.retained();
    expect(retainedA.files.get(fileContextReference(file).contextId)?.file).toBe(file.file);

    const editorBeforeSwitch = composer.editor();
    await composer.show("b");
    // Thread switches swap the draft into the same editor rather than rebuilding it.
    expect(composer.editor()).toBe(editorBeforeSwitch);
    await composer.undo();
    expect(serializeEditorDoc(composer.editor().state.doc).value).toBe("Draft B");
    expect(composer.draft()).toEqual({ value: "Draft B", files: [] });

    await composer.show("a");
    await composer.undo();
    expect(serializeEditorDoc(composer.editor().state.doc).value).toBe(composer.initialValue);
    expect(composer.draft()).toEqual({ value: composer.initialValue, files: [file] });
    expect(composer.draft().files[0]?.file).toBe(file.file);

    await composer.redo();
    expect(serializeEditorDoc(composer.editor().state.doc).value).toBe("");
    expect(composer.draft()).toEqual({ value: "", files: [] });
  });

  it("keeps redo after remounting with the caret inside styled text", async () => {
    await using composer = await mountComposer("**bold** x", false, true);
    const placeCaret = (position: (editor: Editor) => number) =>
      act(async () => {
        const editor = composer.editor();
        const selection = TextSelection.create(editor.state.doc, position(editor));
        editor.view.dispatch(editor.state.tr.setSelection(selection));
      });
    const caretInsideBold = () => placeCaret(() => 3);
    await composer.show("b");
    await placeCaret((editor) => editor.state.doc.content.size - 1);
    await composer.insertText(" y");
    await act(async () => {
      composer.editor().view.dispatch(closeHistory(composer.editor().state.tr));
    });
    await composer.insertText(" z");
    await composer.undo();
    await caretInsideBold();

    // The remounted editor has a new schema, so the history is rebuilt rather than reused.
    await composer.show("a", "draft-a");
    await composer.show("b", "draft-b");
    await caretInsideBold();
    await composer.redo();
    expect(composer.draft().value).toBe("**bold** x y z");
  });

  it("discards stale undo history and releases deleted payloads when the draft changes externally while away", async () => {
    await using composer = await mountComposer("Draft B");
    await composer.deleteDraft();
    const retainedA = composer.retained();
    expect(retainedA.files.size).toBe(1);

    await composer.show("b");
    await composer.setExternalDraft("a", { value: "Externally updated", files: [] });

    await composer.show("a");
    expect(retainedA.files.size).toBe(0);
    await composer.undo();
    expect(composer.draft()).toEqual({ value: "Externally updated", files: [] });
  });
});

describe("an Arabic line", () => {
  async function focusEnd(editor: Editor) {
    // ProseMirror rewrites the DOM caret 20ms after focus. Run that now, or it
    // can undo the first arrow key before ProseMirror reads the native move.
    using _timers = fakeTimers();
    await act(async () => {
      editor.commands.focus("end");
    });
    await vi.waitFor(() => expect(document.activeElement).toBe(editor.view.dom));
    vi.runOnlyPendingTimers();
  }

  it("starts the next line on the right", async () => {
    await using screen = await mountEditor("اكتب الدالة");
    const { editor } = screen;
    await focusEnd(editor);
    await userEvent.keyboard("{Shift>}{Enter}{/Shift}");
    await vi.waitFor(() => expect(editor.state.doc.childCount).toBe(2));
    const box = editor.view.dom.getBoundingClientRect();
    expect(editor.view.coordsAtPos(editor.state.selection.head).left).toBeGreaterThan(
      box.left + box.width / 2,
    );
  });
});

it.each([true])(
  "restores the caret after dictation unlocks the editor (rich text: %s)",
  async (richTextEnabled) => {
    const ui = (disabled: boolean) => (
      <Composer value="Draft" richTextEnabled={richTextEnabled} skills={[]} disabled={disabled} />
    );
    await using screen = await render(ui(false));
    const editor = editorIn(screen.container);
    await act(() => {
      editor.commands.setTextSelection(3);
      editor.view.focus();
    });
    await screen.rerender(ui(true));
    await screen.rerender(ui(false));
    await vi.waitFor(() => {
      expect(editor.view.hasFocus()).toBe(true);
      expect(editor.view.dom.contains(window.getSelection()?.anchorNode ?? null)).toBe(true);
    });
    await userEvent.keyboard("X");
    await vi.waitFor(() => expect(editor.getText()).toBe("DrXaft"));
  },
);

describe("Markdown links", () => {
  const href = "https://t3.codes";

  it("shows a typed link as its label with a favicon, and its Markdown while the caret is inside", async () => {
    await using screen = await mountEditor("see ");
    const { editor } = screen;
    await focusAt(editor, "end");
    await userEvent.keyboard(`[[project website](${href}`);
    await userEvent.keyboard(")");
    await userEvent.keyboard(" now");
    const value = () => serializeEditorDoc(editor.state.doc).value;
    await vi.waitFor(() => expect(value()).toBe(`see [project website](${href}) now`));
    expect(editor.state.doc.textContent).toBe("see project website now");
    const link = editor.view.dom.querySelector("a.composer-link");
    expect(link?.textContent).toBe("project website");
    expect(link?.getAttribute("href")).toBe(href);
    expect(link?.querySelector(".composer-link-favicon img")?.getAttribute("src")).toContain(
      "t3.codes",
    );

    await act(async () => {
      editor.commands.setTextSelection("see proj".length + 1);
    });
    expect(textWithMark(editor, "markdownSource")).toEqual([`[project website](${href})`]);
    expect(editor.view.dom.querySelector("a.composer-link")).toBeNull();
    // The caret beside the link stays outside it.
    await act(async () => {
      editor.commands.setTextSelection("see ".length + 1);
    });
    expect(editor.state.doc.textContent).toBe("see project website now");
    expect(value()).toBe(`see [project website](${href}) now`);
  });

  it("restores a draft's links with their favicons", async () => {
    await using screen = await mountEditor(`see [docs](${href}) and [more](https://x.dev)`);
    const links = screen.container.querySelectorAll("a.composer-link");
    expect(Array.from(links, (link) => link.textContent)).toEqual(["docs", "more"]);
    expect(screen.container.querySelectorAll(".composer-link-favicon")).toHaveLength(2);
  });

  it.each([
    { keys: `[[**bold** label](${href})`, value: `[**bold** label](${href})`, bold: ["bold"] },
    { keys: `![[image](${href})`, value: `![image](${href})`, bold: [] },
    { keys: `\`[[code](${href})\``, value: `\`[code](${href})\``, bold: [] },
  ])("types $value", async ({ keys, value, bold }) => {
    await using screen = await mountEditor("");
    const { editor } = screen;
    await focusAt(editor, "end");
    await userEvent.keyboard(keys);
    await userEvent.keyboard(" ");
    await vi.waitFor(() => expect(serializeEditorDoc(editor.state.doc).value).toBe(`${value} `));
    expect(textWithMark(editor, "bold")).toEqual(bold);
    expect(textWithMark(editor, "link").length > 0).toBe(
      !value.startsWith("!") && !value.startsWith("`"),
    );
  });

  it("links selected text from the URL field and returns to the draft", async () => {
    const editorRef = createRef<ComposerPromptEditorHandle>();
    const onCommandKeyDown = vi.fn(() => false);
    await using screen = await render(
      <Composer
        value="see project website now"
        richTextEnabled
        skills={[]}
        editorRef={editorRef}
        onCommandKeyDown={onCommandKeyDown}
      />,
    );
    const editor = editorIn(screen.container);
    await focusAt(editor, "end");
    const selection = { from: "see ".length + 1, to: "see project website".length + 1 };
    await act(async () => {
      editor.commands.setTextSelection(selection);
    });
    await act(async () => {
      expect(editorRef.current?.openLinkEditor()).toBe(true);
    });
    // The field is portaled outside the composer.
    const field = page.getByRole("textbox", { name: "Link URL" });
    await expect.element(field).toHaveFocus();
    await userEvent.keyboard("t3.codes{Enter}");
    await vi.waitFor(() =>
      expect(serializeEditorDoc(editor.state.doc).value).toBe(`see [project website](${href}) now`),
    );
    await expect.element(field).not.toBeInTheDocument();
    expect(document.activeElement).toBe(editor.view.dom);
    expect(editor.state.selection.from).toBe(selection.to);
    // Enter applied the link without reaching the composer's send handling.
    expect(onCommandKeyDown).not.toHaveBeenCalledWith(
      "Enter",
      expect.anything(),
      expect.anything(),
    );
  });

  it("closes the URL field on Escape and restores the selection", async () => {
    const editorRef = createRef<ComposerPromptEditorHandle>();
    await using screen = await render(
      <Composer value="see project website" richTextEnabled skills={[]} editorRef={editorRef} />,
    );
    const editor = editorIn(screen.container);
    await focusAt(editor, "end");
    const selection = { from: "see ".length + 1, to: "see project website".length + 1 };
    await act(async () => {
      editor.commands.setTextSelection(selection);
      editorRef.current?.openLinkEditor();
    });
    // The field is portaled outside the composer.
    const field = page.getByRole("textbox", { name: "Link URL" });
    await expect.element(field).toHaveFocus();
    await userEvent.keyboard("path:fool{Enter}");
    await expect
      .element(page.getByText("Enter a web address, like t3.codes or localhost:3000"))
      .toBeVisible();
    await expect.element(field).toHaveAttribute("aria-invalid", "true");
    await userEvent.keyboard("{Escape}");
    await expect.element(field).not.toBeInTheDocument();
    expect(document.activeElement).toBe(editor.view.dom);
    expect(editor.state.selection).toMatchObject(selection);
    expect(serializeEditorDoc(editor.state.doc).value).toBe("see project website");
  });

  it.each([
    { name: "a label after `!`, which would send an image", value: "see !docs", select: "docs" },
    { name: "a label holding brackets", value: "fix arr[i] now", select: "arr[i]" },
    { name: "a label ending in a backslash", value: "see path\\ now", select: "path\\" },
    { name: "part of inline code", value: "run `code` now", select: "od" },
    { name: "a label ending in a chip", value: "see @README.md now", select: "see ￼" },
    { name: "a label starting with a chip", value: "@README.md docs now", select: "￼ docs" },
    { name: "only spaces", value: "a   b", select: "   " },
  ])("does not open the URL field for $name", async ({ value, select }) => {
    const editorRef = createRef<ComposerPromptEditorHandle>();
    await using screen = await render(
      <Composer value={value} richTextEnabled skills={[]} editorRef={editorRef} />,
    );
    const editor = editorIn(screen.container);
    await focusAt(editor, "end");
    const text = editor.state.doc.textBetween(0, editor.state.doc.content.size, undefined, "￼");
    const start = text.indexOf(select);
    expect(start).toBeGreaterThanOrEqual(0);
    await act(async () => {
      editor.commands.setTextSelection({ from: start + 1, to: start + 1 + select.length });
    });
    expect(editorRef.current?.openLinkEditor()).toBe(false);
    expect(serializeEditorDoc(editor.state.doc).value).toBe(value);
  });

  it.each([
    { text: `[docs](${href})`, value: "", caret: "end" as const, expected: `[docs](${href})` },
    {
      text: "/foo)",
      value: "[docs](https://a.test/foo will remain",
      caret: "[docs](https://a.test".length + 1,
      expected: "[docs](https://a.test/foo)/foo will remain",
    },
  ])("keeps $text inserted in one go as typed", async ({ text, value, caret, expected }) => {
    await using screen = await mountEditor(value);
    const { editor } = screen;
    await focusAt(editor, caret);
    await act(async () => {
      const { from, to } = editor.state.selection;
      typeText(editor, from, to, text);
    });
    expect(serializeEditorDoc(editor.state.doc).value).toBe(expected);
  });

  it("keeps Markdown characters inside code in a typed link's label", async () => {
    await using screen = await mountEditor("");
    const { editor } = screen;
    await focusAt(editor, "end");
    await userEvent.keyboard(`[[a \`**lit**\` b](${href}) `);
    await vi.waitFor(() =>
      expect(serializeEditorDoc(editor.state.doc).value).toBe(`[a \`**lit**\` b](${href}) `),
    );
    expect(textWithMark(editor, "code")).toEqual(["**lit**"]);
    expect(textWithMark(editor, "link")).toEqual(["a ", "**lit**", " b"]);
  });

  it("styles a typed link after an escaped backtick", async () => {
    await using screen = await mountEditor("");
    const { editor } = screen;
    await focusAt(editor, "end");
    await userEvent.keyboard(`\\\` [[docs](${href}) `);
    await vi.waitFor(() =>
      expect(serializeEditorDoc(editor.state.doc).value).toBe(`\\\` [docs](${href}) `),
    );
    expect(textWithMark(editor, "link")).toEqual(["docs"]);
  });

  it("refuses to link a word after `!` in a line whose other text does not round-trip", async () => {
    const editorRef = createRef<ComposerPromptEditorHandle>();
    await using screen = await render(
      <Composer value="" richTextEnabled skills={[]} editorRef={editorRef} />,
    );
    const editor = editorIn(screen.container);
    const text = "pre**bold** !docs";
    await act(async () => {
      editor.commands.setContent({
        type: "doc",
        content: [{ type: "paragraph", content: [{ type: "text", text }] }],
      });
      editor.commands.setTextSelection({ from: text.indexOf("docs") + 1, to: text.length + 1 });
    });
    expect(editorRef.current?.openLinkEditor()).toBe(false);
  });

  it.each([
    { name: "a caret inside a link's revealed address", value: `[docs](${href}) after`, at: 12 },
    { name: "Select All across a rule", value: "---\ntext", at: "all" as const },
  ])("does not open the URL field for $name", async ({ value, at }) => {
    const editorRef = createRef<ComposerPromptEditorHandle>();
    await using screen = await render(
      <Composer value={value} richTextEnabled skills={[]} editorRef={editorRef} />,
    );
    const editor = editorIn(screen.container);
    if (at === "all") {
      await focusAt(editor, "end");
      await act(async () => {
        editor.commands.selectAll();
      });
    } else {
      await focusAt(editor, 3);
      expect(editor.state.doc.textContent).toBe(value);
      await act(async () => {
        editor.commands.setTextSelection(at);
      });
    }
    expect(editorRef.current?.openLinkEditor()).toBe(false);
    expect(serializeEditorDoc(editor.state.doc).value).toBe(value);
  });

  it("does not link a draft that became read-only while the URL field was open", async () => {
    const editorRef = createRef<ComposerPromptEditorHandle>();
    const ui = (disabled: boolean) => (
      <Composer
        value="docs here"
        richTextEnabled
        skills={[]}
        editorRef={editorRef}
        disabled={disabled}
      />
    );
    await using screen = await render(ui(false));
    const editor = editorIn(screen.container);
    await focusAt(editor, "end");
    await act(async () => {
      editor.commands.setTextSelection({ from: 1, to: 5 });
      editorRef.current?.openLinkEditor();
    });
    const field = page.getByRole("textbox", { name: "Link URL" });
    await expect.element(field).toHaveFocus();
    await screen.rerender(ui(true));
    await userEvent.click(field);
    await userEvent.keyboard("t3.codes{Enter}");
    await expect.element(field).not.toBeInTheDocument();
    expect(serializeEditorDoc(editor.state.doc).value).toBe("docs here");
  });

  it("closes the URL field when another draft takes the editor", async () => {
    const editorRef = createRef<ComposerPromptEditorHandle>();
    const ui = (draftKey: string, value: string) => (
      <ComposerPromptEditor
        draftKey={draftKey}
        editorRef={editorRef}
        value={value}
        cursor={value.length}
        richTextEnabled
        contextRecords={new Map()}
        skills={[]}
        disabled={false}
        placeholder=""
        onChange={() => {}}
        onPaste={() => {}}
      />
    );
    await using screen = await render(ui("a", "docs here"));
    const editor = editorIn(screen.container);
    await focusAt(editor, "end");
    await act(async () => {
      editor.commands.setTextSelection({ from: 1, to: 5 });
      editorRef.current?.openLinkEditor();
    });
    const field = page.getByRole("textbox", { name: "Link URL" });
    await expect.element(field).toHaveFocus();
    expect(editor.view.dom.querySelector(".composer-link-pending")).not.toBeNull();
    await screen.rerender(ui("b", "other draft"));
    await expect.element(field).not.toBeInTheDocument();
    expect(editor.view.dom.querySelector(".composer-link-pending")).toBeNull();
    expect(serializeEditorDoc(editor.state.doc).value).toBe("other draft");
  });

  it.each([
    { name: "a literal `*` beside it", value: `see [docs](${href})* here` },
    { name: "a very long address", value: `see [docs](${href}/?q=${"a".repeat(132_000)}) here` },
  ])("shows a link's Markdown with $name", async ({ value }) => {
    await using screen = await mountEditor(value);
    const { editor } = screen;
    await focusAt(editor, "see do".length + 1);
    expect(textWithMark(editor, "markdownSource")).toHaveLength(1);
    expect(serializeEditorDoc(editor.state.doc).value).toBe(value);
  });

  it("keeps a whole link typed over a selection as typed", async () => {
    await using screen = await mountEditor(`[old](${href}`);
    const { editor } = screen;
    await focusAt(editor, "end");
    await act(async () => {
      editor.commands.setTextSelection({ from: 1, to: editor.state.doc.content.size - 1 });
      const { from, to } = editor.state.selection;
      typeText(editor, from, to, `[new](${href})`);
    });
    expect(serializeEditorDoc(editor.state.doc).value).toBe(`[new](${href})`);
    expect(textWithMark(editor, "link")).toEqual(["new"]);
  });

  it("keeps an inner link's address when an outer link is typed around it", async () => {
    await using screen = await mountEditor("");
    const { editor } = screen;
    await focusAt(editor, "end");
    await userEvent.keyboard("[[[[docs](https://a.dev)](https://b.dev) ");
    await vi.waitFor(() =>
      expect(serializeEditorDoc(editor.state.doc).value).toBe(
        "[[docs](https://a.dev)](https://b.dev) ",
      ),
    );
  });

  it("styles a typed link after a link whose label holds a backtick", async () => {
    await using screen = await mountEditor(`[literal \` tick](${href}) `);
    const { editor } = screen;
    await focusAt(editor, "end");
    await userEvent.keyboard("[[docs](https://example.com) ");
    await vi.waitFor(() =>
      expect(textWithMark(editor, "link")).toEqual(["literal ` tick", "docs"]),
    );
  });

  it("keeps a `)` typed just before a shown link's closing `)`", async () => {
    const value = `[docs](${href}) after`;
    await using screen = await mountEditor(value);
    const { editor } = screen;
    await focusAt(editor, 3);
    expect(editor.state.doc.textContent).toBe(value);
    await act(async () => {
      editor.commands.setTextSelection(value.indexOf(") after") + 1);
    });
    await userEvent.keyboard("){End}");
    await vi.waitFor(() =>
      expect(serializeEditorDoc(editor.state.doc).value).toBe(`[docs](${href})) after`),
    );
  });

  it("hides a link's Markdown when the caret leaves past a literal `*` beside it", async () => {
    await using screen = await mountEditor(`see [docs](${href})*`);
    const { editor } = screen;
    await focusAt(editor, "see do".length + 1);
    expect(textWithMark(editor, "markdownSource")).toHaveLength(1);
    await userEvent.keyboard("{End}");
    await vi.waitFor(() => expect(editor.state.doc.textContent).toBe("see docs*"));
    expect(editor.view.dom.querySelectorAll(".composer-link-favicon")).toHaveLength(1);
  });

  it("keeps a caret in a link's address when rich text is turned on", async () => {
    const value = `[docs](https://t3.codes) after`;
    const ui = (richTextEnabled: boolean) => (
      <Composer value={value} richTextEnabled={richTextEnabled} skills={[]} />
    );
    await using screen = await render(ui(false));
    const plain = editorIn(screen.container);
    await focusAt(plain, "[docs](https://t3".length + 1);
    await screen.rerender(ui(true));
    const editor = editorIn(screen.container);
    await vi.waitFor(() => expect(editor.view.hasFocus()).toBe(true));
    await userEvent.keyboard("X");
    await vi.waitFor(() =>
      expect(serializeEditorDoc(editor.state.doc).value).toBe(`[docs](https://t3X.codes) after`),
    );
  });

  it.each([
    {
      value: "see **bold word here** now",
      select: "word",
      expected: `see **bold [word](${href}) here** now`,
    },
    { value: "see \\!docs", select: "docs", expected: `see \\![docs](${href})` },
  ])("links $select in $value", async ({ value, select, expected }) => {
    const editorRef = createRef<ComposerPromptEditorHandle>();
    await using screen = await render(
      <Composer value={value} richTextEnabled skills={[]} editorRef={editorRef} />,
    );
    const editor = editorIn(screen.container);
    await focusAt(editor, "end");
    const text = editor.state.doc.textContent;
    await act(async () => {
      editor.commands.setTextSelection({
        from: text.indexOf(select) + 1,
        to: text.indexOf(select) + 1 + select.length,
      });
    });
    await act(async () => {
      expect(editorRef.current?.openLinkEditor()).toBe(true);
    });
    await expect.element(page.getByRole("textbox", { name: "Link URL" })).toHaveFocus();
    await userEvent.keyboard("t3.codes{Enter}");
    await vi.waitFor(() => expect(serializeEditorDoc(editor.state.doc).value).toBe(expected));
  });

  it.each([
    { name: "a word inside a literal code span", text: "two `read docs here`", select: "docs" },
  ])("refuses to link $name", async ({ text, select }) => {
    const editorRef = createRef<ComposerPromptEditorHandle>();
    await using screen = await render(
      <Composer value="" richTextEnabled skills={[]} editorRef={editorRef} />,
    );
    const editor = editorIn(screen.container);
    await act(async () => {
      editor.commands.setContent({
        type: "doc",
        content: [{ type: "paragraph", content: [{ type: "text", text }] }],
      });
      editor.commands.setTextSelection({
        from: text.indexOf(select) + 1,
        to: text.indexOf(select) + 1 + select.length,
      });
    });
    expect(editorRef.current?.openLinkEditor()).toBe(false);
  });

  it("does not open the URL field for a selection reaching into a shown address", async () => {
    const editorRef = createRef<ComposerPromptEditorHandle>();
    const value = `[docs](${href}) after`;
    await using screen = await render(
      <Composer value={value} richTextEnabled skills={[]} editorRef={editorRef} />,
    );
    const editor = editorIn(screen.container);
    await focusAt(editor, 3);
    expect(editor.state.doc.textContent).toBe(value);
    const start = value.indexOf("codes)");
    await act(async () => {
      editor.commands.setTextSelection({ from: start + 1, to: value.length + 1 });
    });
    expect(editorRef.current?.openLinkEditor()).toBe(false);
  });

  it("keeps an existing link when a typed link's address would swallow it", async () => {
    await using screen = await mountEditor("[docs](https://one.dev)");
    const { editor } = screen;
    await focusAt(editor, 1);
    await userEvent.keyboard("[[outer](https://{End})");
    await vi.waitFor(() =>
      expect(serializeEditorDoc(editor.state.doc).value).toBe(
        "[outer](https://[docs](https://one.dev))",
      ),
    );
  });

  it("refuses to link an occurrence that would read back as an image", async () => {
    const editorRef = createRef<ComposerPromptEditorHandle>();
    await using screen = await render(
      <Composer value="" richTextEnabled skills={[]} editorRef={editorRef} />,
    );
    const editor = editorIn(screen.container);
    const text = "[docs](https://example.com) !docs";
    await act(async () => {
      // Plain Markdown that stays text, as undo leaves it.
      editor
        .chain()
        .command(({ tr }) => {
          tr.setMeta("addToHistory", false);
          return true;
        })
        .setContent({
          type: "doc",
          content: [{ type: "paragraph", content: [{ type: "text", text }] }],
        })
        .run();
      editor.commands.setTextSelection({ from: text.length - 3, to: text.length + 1 });
    });
    expect(editorRef.current?.openLinkEditor()).toBe(false);
  });

  it.each([
    { value: "[literal *open](https://one.dev)", keys: " now*" },
    { value: "[literal `open](https://one.dev)", keys: " now`" },
  ])(
    "keeps a delimiter in $value from pairing with one typed after it",
    async ({ value, keys }) => {
      await using screen = await mountEditor(value);
      const { editor } = screen;
      await focusAt(editor, "end");
      await userEvent.keyboard(keys);
      await vi.waitFor(() =>
        expect(serializeEditorDoc(editor.state.doc).value).toBe(`${value}${keys}`),
      );
    },
  );

  it("replaces a shown address with pasted lines", async () => {
    const value = `[docs](${href}) after`;
    await using screen = await mountEditor(value);
    const { editor } = screen;
    await focusAt(editor, 3);
    expect(editor.state.doc.textContent).toBe(value);
    const start = value.indexOf(href);
    await act(async () => {
      editor.commands.setTextSelection({ from: start + 1, to: start + 1 + href.length });
      const clipboardData = new DataTransfer();
      clipboardData.setData("text/plain", "https://other.dev\n");
      editor.view.dom.dispatchEvent(
        new ClipboardEvent("paste", { clipboardData, cancelable: true }),
      );
    });
    const result = serializeEditorDoc(editor.state.doc).value;
    // Pasted lines join the caret's line; the selected address is gone.
    expect(result).toBe("[docs](https://other.dev\n) after");
  });

  it("replaces a selected `)` and the markers after it", async () => {
    const value = `**Read [docs](${href})** after`;
    await using screen = await mountEditor(value);
    const { editor } = screen;
    await focusAt(editor, 3);
    expect(editor.state.doc.textContent).toBe(value);
    const close = value.indexOf(")**");
    await act(async () => {
      editor.commands.setTextSelection({ from: close + 1, to: close + 4 });
    });
    await userEvent.keyboard("){End}");
    await vi.waitFor(() =>
      expect(serializeEditorDoc(editor.state.doc).value).toBe(`**Read [docs](${href}) after`),
    );
  });

  it("styles a typed link right after a link whose label ends in `!`", async () => {
    await using screen = await mountEditor("[wow!](https://one.dev)");
    const { editor } = screen;
    await focusAt(editor, "end");
    await userEvent.keyboard("[[docs](https://two.dev) ");
    await vi.waitFor(() => expect(textWithMark(editor, "link")).toEqual(["wow!", "docs"]));
  });

  it("hides a link's Markdown with the caret between its `)` and literal markers", async () => {
    const value = "see [docs](https://one.dev)** after";
    await using screen = await mountEditor(value);
    const { editor } = screen;
    await focusAt(editor, "see do".length + 1);
    expect(editor.state.doc.textContent).toBe(value);
    await act(async () => {
      editor.commands.setTextSelection(value.indexOf("** after") + 1);
    });
    expect(editor.state.doc.textContent).toBe("see docs** after");
  });

  it("hides the Markdown of a neighbouring link the caret has left", async () => {
    const value = "[first](https://one.dev)[second](https://two.dev) after";
    await using screen = await mountEditor(value);
    const { editor } = screen;
    await focusAt(editor, "end");
    await act(async () => {
      editor.commands.selectAll();
    });
    expect(editor.state.doc.textContent).toBe(value);
    await act(async () => {
      editor.commands.setTextSelection(3);
    });
    expect(textWithMark(editor, "markdownSource")).toEqual(["[first](https://one.dev)"]);
    expect(textWithMark(editor, "link")).toEqual(["second"]);
  });

  it.each([
    {
      name: "ArrowRight",
      value: `[docs](${href})`,
      keys: "{ArrowRight}X",
      expected: `[dXocs](${href})`,
    },
    {
      name: "Delete",
      value: `[docs](${href}) now`,
      keys: "{Delete}",
      expected: `[ocs](${href}) now`,
    },
    {
      name: "Delete before an emoji",
      value: `[🚀 go](${href}) now`,
      keys: "{Delete}",
      expected: `[ go](${href}) now`,
    },
    {
      name: "ArrowRight before an emoji",
      value: `[🚀 go](${href})`,
      keys: "{ArrowRight}X",
      expected: `[🚀X go](${href})`,
    },
  ])("moves into a link that starts the line with one $name", async ({ value, keys, expected }) => {
    await using screen = await mountEditor(value);
    const { editor } = screen;
    await focusAt(editor, 1);
    expect(editor.state.doc.textContent).toBe(
      value.slice(1, value.indexOf("]")) + value.slice(value.indexOf(")") + 1),
    );
    await userEvent.keyboard(keys);
    await vi.waitFor(() => expect(serializeEditorDoc(editor.state.doc).value).toBe(expected));
  });

  it("extends a selection into a link that starts the line with one Shift+ArrowRight", async () => {
    await using screen = await mountEditor(`[docs](${href})`);
    const { editor } = screen;
    await focusAt(editor, 1);
    await userEvent.keyboard("{Shift>}{ArrowRight}{/Shift}");
    await vi.waitFor(() => expect(editor.state.selection.empty).toBe(false));
    expect(
      editor.state.doc.textBetween(editor.state.selection.from, editor.state.selection.to),
    ).toContain("d");
  });

  it.each([
    {
      name: "brackets added around existing words",
      value: "see project link(http://localhost:3000) now",
      edits: async (editor: Editor) => {
        await act(async () => {
          editor.commands.setTextSelection("see ".length + 1);
        });
        await userEvent.keyboard("[[");
        await act(async () => {
          editor.commands.setTextSelection("see [project link".length + 1);
        });
        await userEvent.keyboard("]{End}");
      },
    },
    {
      name: "an address typed into empty parentheses",
      value: "see [project link]() now",
      edits: async (editor: Editor) => {
        await act(async () => {
          editor.commands.setTextSelection("see [project link](".length + 1);
        });
        await userEvent.keyboard("http://localhost:3000{End}");
      },
    },
  ])("links Markdown completed by $name once the caret leaves", async ({ value, edits }) => {
    await using screen = await mountEditor(value);
    const { editor } = screen;
    await focusAt(editor, "end");
    await edits(editor);
    await vi.waitFor(() => expect(textWithMark(editor, "link")).toEqual(["project link"]));
    expect(serializeEditorDoc(editor.state.doc).value).toBe(
      "see [project link](http://localhost:3000) now",
    );
  });

  it("shows Markdown completed around the caret as source until the caret leaves", async () => {
    await using screen = await mountEditor("see [project link]( now");
    const { editor } = screen;
    await focusAt(editor, "end");
    await act(async () => {
      editor.commands.setTextSelection("see [project link](".length + 1);
    });
    await userEvent.keyboard("https://t3.codes){ArrowLeft}{ArrowLeft}");
    expect(textWithMark(editor, "markdownSource")).toEqual(["[project link](https://t3.codes)"]);
    await userEvent.keyboard("{End}");
    await vi.waitFor(() => expect(textWithMark(editor, "link")).toEqual(["project link"]));
  });

  it("leaves a typed link turned back into text by Backspace as text", async () => {
    await using screen = await mountEditor("");
    const { editor } = screen;
    await focusAt(editor, "end");
    await userEvent.keyboard(`[[docs](${href})`);
    await vi.waitFor(() => expect(textWithMark(editor, "link")).toEqual(["docs"]));
    await userEvent.keyboard("{Backspace} more");
    await vi.waitFor(() =>
      expect(serializeEditorDoc(editor.state.doc).value).toBe(`[docs](${href}) more`),
    );
    expect(textWithMark(editor, "link")).toEqual([]);
  });

  it("does not open the URL field for a link's revealed address", async () => {
    const editorRef = createRef<ComposerPromptEditorHandle>();
    const value = "[docs](https://old.test) after";
    await using screen = await render(
      <Composer value={value} richTextEnabled skills={[]} editorRef={editorRef} />,
    );
    const editor = editorIn(screen.container);
    await focusAt(editor, 3);
    expect(editor.state.doc.textContent).toBe(value);
    const start = value.indexOf("old.test");
    await act(async () => {
      editor.commands.setTextSelection({ from: start + 1, to: start + 1 + "old.test".length });
    });
    expect(editorRef.current?.openLinkEditor()).toBe(false);
  });

  it("links the words of a selection without the spaces around them", async () => {
    const editorRef = createRef<ComposerPromptEditorHandle>();
    await using screen = await render(
      <Composer value="see the docs now" richTextEnabled skills={[]} editorRef={editorRef} />,
    );
    const editor = editorIn(screen.container);
    await focusAt(editor, "end");
    await act(async () => {
      editor.commands.setTextSelection({ from: "see".length + 1, to: "see the docs ".length + 1 });
      editorRef.current?.openLinkEditor();
    });
    await expect.element(page.getByRole("textbox", { name: "Link URL" })).toHaveFocus();
    await userEvent.keyboard("t3.codes{Enter}");
    await vi.waitFor(() =>
      expect(serializeEditorDoc(editor.state.doc).value).toBe(`see [the docs](${href}) now`),
    );
  });

  it("styles a typed link whose label holds inline code", async () => {
    await using screen = await mountEditor("");
    const { editor } = screen;
    await focusAt(editor, "end");
    await userEvent.keyboard(`[[a \`code\` b](${href}) `);
    await vi.waitFor(() =>
      expect(serializeEditorDoc(editor.state.doc).value).toBe(`[a \`code\` b](${href}) `),
    );
    expect(textWithMark(editor, "link")).toEqual(["a ", "code", " b"]);
    expect(textWithMark(editor, "code")).toEqual(["code"]);
  });

  it("styles a revealed link again after its `)` is retyped over itself", async () => {
    const value = `[abc](${href}) after`;
    await using screen = await mountEditor(value);
    const { editor } = screen;
    await focusAt(editor, 3);
    expect(editor.state.doc.textContent).toBe(value);
    const close = value.indexOf(") after");
    await act(async () => {
      editor.commands.setTextSelection({ from: close + 1, to: close + 2 });
    });
    await userEvent.keyboard("){End}");
    await vi.waitFor(() => expect(editor.state.doc.textContent).toBe("abc after"));
    expect(textWithMark(editor, "link")).toEqual(["abc"]);
  });

  it("keeps a link's favicon when undo restores its source and the caret leaves", async () => {
    await using screen = await mountEditor(`[abc](${href}) after`);
    const { editor } = screen;
    await focusAt(editor, 3);
    await userEvent.keyboard("X{End}");
    await vi.waitFor(() => expect(editor.state.doc.textContent).toBe("abXc after"));
    await act(async () => {
      editor.commands.undo();
    });
    await act(async () => {
      editor.commands.setTextSelection(editor.state.doc.content.size - 1);
    });
    expect(serializeEditorDoc(editor.state.doc).value).toBe(`[abc](${href}) after`);
    await vi.waitFor(() =>
      expect(editor.view.dom.querySelectorAll(".composer-link-favicon")).toHaveLength(1),
    );
  });

  it("does not open the URL field for a selection across lines", async () => {
    const editorRef = createRef<ComposerPromptEditorHandle>();
    await using screen = await render(
      <Composer value={"one\ntwo"} richTextEnabled skills={[]} editorRef={editorRef} />,
    );
    const editor = editorIn(screen.container);
    await focusAt(editor, "end");
    await act(async () => {
      editor.commands.selectAll();
    });
    expect(editorRef.current?.openLinkEditor()).toBe(false);
  });
});

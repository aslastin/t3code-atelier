import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { EnvironmentId, ProjectEntryError, ThreadId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { m as resolve } from "~/i18n/messages";

import { deleteFileEntry, renameFileEntry } from "./fileEntryActions";

vi.mock(import("@t3tools/client-runtime/state/runtime"), async (importOriginal) => ({
  ...(await importOriginal()),
  runAtomCommand: vi.fn(),
  executeAtomQuery: vi.fn(),
}));
vi.mock("~/state/projects", () => ({
  projectEnvironment: {
    createEntry: "createEntry",
    renameEntry: "renameEntry",
    deleteEntry: "deleteEntry",
    writeFile: "writeFile",
    listEntries: () => "listEntries",
    fileEntriesRevision: Atom.family(() => Atom.make(0)),
    optimisticFile: Atom.family(() => Atom.make(null)),
  },
}));
vi.mock("~/connection/catalog", () => ({
  environmentCatalog: { sessionGenerationAtom: () => Atom.make(0) },
}));
vi.mock("./fileSaveSessions", () => ({
  holdFileSaves: async () => () => {},
  discardFileSaves: () => {},
  openFileSaveTargets: () => [],
}));

const environmentId = EnvironmentId.make("env-1");
const workspace = {
  environmentId,
  cwd: "/repo",
  threadRef: scopeThreadRef(environmentId, ThreadId.make("thread-1")),
};

const exists = (relativePath: string) =>
  AsyncResult.failure(
    Cause.fail(new ProjectEntryError({ failure: "entry_exists", relativePath, message: "exists" })),
  );

/** Answers each rename with `answers[from]` once `release(from)` runs; anything else succeeds. */
function scriptRenames(answers: Record<string, string | null>) {
  const calls: string[] = [];
  const gates = new Map<string, () => void>();
  const waits = new Map(
    Object.keys(answers).map((from) => [
      from,
      new Promise<void>((done) => {
        gates.set(from, done);
      }),
    ]),
  );
  vi.mocked(runAtomCommand).mockImplementation(async (_registry, command, args) => {
    const input = (args as { input: { relativePath: string; newName?: string } }).input;
    calls.push(`${String(command)} ${input.relativePath}`);
    if (String(command) !== "renameEntry")
      return AsyncResult.success({ relativePath: input.relativePath });
    await waits.get(input.relativePath);
    const to = answers[input.relativePath];
    return to === null
      ? exists(input.newName!)
      : AsyncResult.success({ relativePath: to ?? input.newName });
  });
  return { calls, release: (from: string) => gates.get(from)!() };
}

it("does not delete under a new name whose rename failed while the dialog was open", async () => {
  const { calls, release } = scriptRenames({ "a.txt": null });

  // The tree shows `b.txt` at once, and an unlisted file by that name already exists.
  const renamed = renameFileEntry(workspace, "a.txt", "b.txt", resolve);
  const deleted = deleteFileEntry(
    workspace,
    "b.txt",
    {
      kind: "file",
      confirm: async () => {
        release("a.txt");
        await renamed;
        return true;
      },
    },
    resolve,
  );

  expect((await renamed)._tag).toBe("failed");
  expect((await deleted)._tag).toBe("failed");
  expect(calls).toEqual(["renameEntry a.txt"]);
});

it("acts on a name whose latest rename landed, though an earlier one to it failed", async () => {
  const { calls, release } = scriptRenames({ a: null, d: "b" });

  const first = renameFileEntry(workspace, "a", "b", resolve);
  const second = renameFileEntry(workspace, "b", "c", resolve);
  const third = renameFileEntry(workspace, "d", "b", resolve);
  const fourth = renameFileEntry(workspace, "b", "e", resolve);
  release("a");
  release("d");

  expect((await first)._tag).toBe("failed");
  expect((await second)._tag).toBe("failed");
  expect((await third)._tag).toBe("done");
  expect((await fourth)._tag).toBe("done");
  expect(calls).toEqual(["renameEntry a", "renameEntry d", "renameEntry b"]);
});

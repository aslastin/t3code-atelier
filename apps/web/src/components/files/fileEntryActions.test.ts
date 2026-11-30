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

it("does not delete under a new name whose rename failed", async () => {
  let failRename!: () => void;
  const calls: string[] = [];
  vi.mocked(runAtomCommand).mockImplementation(async (_registry, command) => {
    calls.push(String(command));
    if (String(command) !== "renameEntry") return AsyncResult.success({ relativePath: "b.txt" });
    await new Promise<void>((done) => {
      failRename = done;
    });
    return AsyncResult.failure(
      Cause.fail(
        new ProjectEntryError({
          failure: "entry_exists",
          relativePath: "b.txt",
          message: "exists",
        }),
      ),
    );
  });

  // The tree shows `b.txt` at once, and an unlisted file by that name already exists.
  const renamed = renameFileEntry(workspace, "a.txt", "b.txt", resolve);
  const deleted = deleteFileEntry(
    workspace,
    "b.txt",
    { kind: "file", confirm: async () => true },
    resolve,
  );
  await vi.waitFor(() => expect(calls).toEqual(["renameEntry"]));
  failRename();

  expect((await renamed)._tag).toBe("failed");
  expect((await deleted)._tag).toBe("failed");
  expect(calls).toEqual(["renameEntry"]);
});

import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { executeAtomQuery, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { EnvironmentId, ProjectEntryError, ThreadId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { m as resolve } from "~/i18n/messages";

import { renameFileEntry } from "./fileEntryActions";
import { getUnsavedProjectFileQueryData, setProjectFileQueryData } from "./projectFilesQueryState";

vi.mock(import("@t3tools/client-runtime/state/runtime"), async (importOriginal) => ({
  ...(await importOriginal()),
  runAtomCommand: vi.fn(),
  executeAtomQuery: vi.fn(),
}));
const optimisticFiles = Atom.family((_key: string) => Atom.make<unknown>(null));
vi.mock("~/state/projects", () => ({
  projectEnvironment: {
    createEntry: "createEntry",
    renameEntry: "renameEntry",
    deleteEntry: "deleteEntry",
    writeFile: "writeFile",
    listEntries: () => "listEntries",
    fileEntriesRevision: Atom.family(() => Atom.make(0)),
    optimisticFile: (key: object) => optimisticFiles(JSON.stringify(key)),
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

it("does not rename onto unsaved edits of a file that vanished in a failed action", async () => {
  const calls: string[] = [];
  vi.mocked(runAtomCommand).mockImplementation(async (_registry, command, args) => {
    const { relativePath } = (args as { input: { relativePath: string } }).input;
    calls.push(`${String(command)} ${relativePath}`);
    return AsyncResult.failure(
      Cause.fail(new ProjectEntryError({ failure: "vcs_failed", relativePath, message: "failed" })),
    );
  });
  // The failed rename moved `b.txt` away after all.
  vi.mocked(executeAtomQuery).mockResolvedValue(
    AsyncResult.success({ entries: [], truncated: false }),
  );
  setProjectFileQueryData(environmentId, workspace.cwd, "b.txt", "edits");

  expect((await renameFileEntry(workspace, "b.txt", "c.txt", resolve))._tag).toBe("failed");
  const onto = await renameFileEntry(workspace, "a.txt", "b.txt", resolve);

  expect(onto).toMatchObject({ _tag: "failed", message: expect.stringContaining("b.txt") });
  expect(calls).toEqual(["renameEntry b.txt"]);
  expect(getUnsavedProjectFileQueryData(environmentId, workspace.cwd, "b.txt")?.contents).toBe(
    "edits",
  );
});

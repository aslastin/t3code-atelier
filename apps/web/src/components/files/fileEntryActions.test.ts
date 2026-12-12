// oxlint-disable t3code/no-mock-soup-in-tests -- Atelier fork test, cleaned up in #200.
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { executeAtomQuery, runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { EnvironmentId, ProjectEntryError, ThreadId } from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import { AsyncResult, Atom } from "effect/reactivity";
import { expect, it, vi } from "vite-plus/test";

import { m as resolve } from "~/i18n/messages";

import { useRightPanelStore } from "~/rightPanelStore";

import { renameFileEntry } from "./fileEntryActions";
import { holdFileSaves } from "./fileSaveSessions";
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
  holdFileSaves: vi.fn(async () => () => {}),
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

it("does not rename onto a vanished file edited while the source's pending save flushed", async () => {
  const calls: string[] = [];
  vi.mocked(runAtomCommand).mockImplementation(async (_registry, command, args) => {
    const { relativePath } = (args as { input: { relativePath: string } }).input;
    calls.push(`${String(command)} ${relativePath}`);
    return AsyncResult.failure(
      Cause.fail(new ProjectEntryError({ failure: "vcs_failed", relativePath, message: "failed" })),
    );
  });
  vi.mocked(executeAtomQuery).mockResolvedValue(
    AsyncResult.success({ entries: [], truncated: false }),
  );
  // A clean tab of `held.txt`, which the failed rename turns out to have moved away.
  useRightPanelStore.getState().openFile(workspace.threadRef, "held.txt");
  expect((await renameFileEntry(workspace, "held.txt", "c.txt", resolve))._tag).toBe("failed");

  vi.mocked(holdFileSaves).mockImplementation(async (_matches, options) => {
    if (options?.flush) setProjectFileQueryData(environmentId, workspace.cwd, "held.txt", "typed");
    return () => {};
  });
  const onto = await renameFileEntry(workspace, "a.txt", "held.txt", resolve);

  expect(onto._tag).toBe("failed");
  expect(calls).toEqual(["renameEntry held.txt"]);
  expect(getUnsavedProjectFileQueryData(environmentId, workspace.cwd, "held.txt")?.contents).toBe(
    "typed",
  );
});

import type { EnvironmentConnectionPhase } from "@t3tools/client-runtime/connection";
import {
  EnvironmentId,
  ProviderDriverKind,
  ProviderInstanceId,
  type ServerProvider,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  groupWelcomeAgents,
  resolveWelcomeEnvironmentId,
  welcomeRequest,
} from "./welcomePage.logic";

function provider(name: string, overrides: Partial<ServerProvider> = {}): ServerProvider {
  return {
    instanceId: ProviderInstanceId.make(name.toLowerCase()),
    driver: ProviderDriverKind.make(name.toLowerCase()),
    displayName: name,
    enabled: true,
    installed: true,
    version: "1.0.0",
    status: "ready",
    auth: { status: "authenticated" },
    checkedAt: "2026-08-23T00:00:00.000Z",
    models: [],
    slashCommands: [],
    skills: [],
    ...overrides,
  };
}

const nameOf = (entry: ServerProvider) => entry.displayName ?? entry.driver;
const names = (entries: ReadonlyArray<ServerProvider>) => entries.map(nameOf);
const allowAll = () => true;

describe("groupWelcomeAgents", () => {
  it("lists agents on the computer by state, then name, and everything else by name", () => {
    const groups = groupWelcomeAgents(
      [
        provider("Zeta", { auth: { status: "unauthenticated" }, status: "error" }),
        provider("Kiro"),
        provider("Pi", { enabled: false, status: "disabled" }),
        provider("Grok", { installed: false, status: "error", auth: { status: "unknown" } }),
        provider("Claude"),
        provider("Cursor", { installed: false, status: "warning", auth: { status: "unknown" } }),
        // Dev servers always have this one ready; it must not count as a set-up agent.
        { ...provider("Replay"), instanceId: ProviderInstanceId.make("devReplay") },
      ],
      undefined,
      nameOf,
      allowAll,
    );

    expect(names(groups.found)).toEqual(["Claude", "Kiro", "Zeta"]);
    // Cursor is still being checked; it stays listed instead of disappearing.
    expect(names(groups.available)).toEqual(["Cursor", "Grok", "Pi", "Replay"]);
    expect(groups.checking).toBe(true);
    expect(groups.readyCount).toBe(2);
  });

  it("puts Claude Code, Codex, and Antigravity first in that order, whatever their state", () => {
    const named = (name: string, driver: string, overrides: Partial<ServerProvider> = {}) =>
      provider(name, { driver: ProviderDriverKind.make(driver), ...overrides });
    const groups = groupWelcomeAgents(
      [
        named("Antigravity", "antigravity", { enabled: false, status: "disabled" }),
        // A second Codex account is listed like any other agent; the default instance leads.
        named("Codex_Work", "codex"),
        named("Codex", "codex", {
          instanceId: ProviderInstanceId.make("codex"),
          installed: false,
          status: "error",
          auth: { status: "unknown" },
        }),
        named("Claude", "claudeAgent", { instanceId: ProviderInstanceId.make("claudeAgent") }),
        provider("Pi"),
      ],
      undefined,
      nameOf,
      allowAll,
    );

    expect(names(groups.firstClass)).toEqual(["Claude", "Codex", "Antigravity"]);
    expect(names(groups.found)).toEqual(["Codex_Work", "Pi"]);
    expect(groups.readyCount).toBe(3);
  });
});

describe("resolveWelcomeEnvironmentId", () => {
  const primary = EnvironmentId.make("primary");
  const remote = EnvironmentId.make("remote");
  const resolve = (
    requested: EnvironmentId | undefined,
    phase: EnvironmentConnectionPhase | undefined,
    overrides: {
      primary?: EnvironmentId | null;
      catalogReady?: boolean;
      fellBack?: boolean;
      importShortcut?: boolean;
    } = {},
  ) =>
    resolveWelcomeEnvironmentId({
      requested,
      primary: overrides.primary === undefined ? primary : overrides.primary,
      catalogReady: overrides.catalogReady ?? true,
      fellBack: overrides.fellBack ?? false,
      importShortcut: overrides.importShortcut ?? false,
      phaseOf: (environmentId) => (environmentId === remote ? phase : "connected"),
    });

  it("sets up the requested computer once it is connected and waits for its first connection", () => {
    expect(resolve(remote, "connected")).toBe(remote);
    expect(resolve(remote, "connecting")).toBeUndefined();
    expect(resolve(remote, "connected", { catalogReady: false })).toBeUndefined();
  });

  it("falls back to the primary computer for an unknown, turned off, or failing one", () => {
    for (const phase of [undefined, "available", "offline", "reconnecting", "error"] as const) {
      expect(resolve(remote, phase)).toBe(primary);
    }
    expect(resolve(undefined, undefined)).toBe(primary);
    expect(resolve(primary, undefined)).toBe(primary);
  });

  it("stays on the primary computer after falling back, even once the requested one connects", () => {
    expect(resolve(remote, "connected", { fellBack: true })).toBe(primary);
  });

  it("keeps a project import shortcut on the computer it names, or shows none", () => {
    const importShortcut = true;
    // Known to the catalog is enough; the primary computer never stands in.
    expect(resolve(remote, "offline", { importShortcut })).toBe(remote);
    expect(resolve(remote, undefined, { importShortcut })).toBeNull();
    expect(resolve(undefined, undefined, { importShortcut })).toBeNull();
    expect(resolve(remote, "connected", { importShortcut, catalogReady: false })).toBeUndefined();
    // The shortcut's own computer wins over `?environmentId=`: its history is read on opening.
    expect(welcomeRequest({ hash: `projects:${remote}`, searchEnvironmentId: primary })).toEqual({
      importShortcut,
      resumeAgents: false,
      requested: remote,
    });
    expect(welcomeRequest({ hash: "projects:", searchEnvironmentId: primary })).toEqual({
      importShortcut,
      resumeAgents: false,
      requested: undefined,
    });
    expect(welcomeRequest({ hash: "", searchEnvironmentId: remote })).toEqual({
      importShortcut: false,
      resumeAgents: false,
      requested: remote,
    });
    // A Set up shortcut names its computer too, and that computer is set up like a picked one.
    expect(welcomeRequest({ hash: `agents:${remote}`, searchEnvironmentId: undefined })).toEqual({
      importShortcut: false,
      resumeAgents: true,
      requested: remote,
    });
  });

  it("waits for the primary computer only until the catalog loads", () => {
    expect(resolve(undefined, undefined, { primary: null, catalogReady: false })).toBeUndefined();
    expect(resolve(undefined, undefined, { primary: null })).toBeNull();
    expect(resolve(remote, "error", { primary: null })).toBeNull();
  });
});

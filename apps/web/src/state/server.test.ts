import {
  BearerConnectionTarget,
  PrimaryConnectionTarget,
  RelayConnectionTarget,
  type EnvironmentConnectionPhase,
} from "@t3tools/client-runtime/connection";
import { EnvironmentId, type KeybindingRule, type ServerConfig } from "@t3tools/contracts";
import {
  DEFAULT_KEYBINDINGS,
  DEFAULT_RESOLVED_KEYBINDINGS,
  compileResolvedKeybindingsConfig,
  extractKeybindingOverrides,
} from "@t3tools/shared/keybindings";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";
import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import {
  shouldSubscribeEnvironmentThemes,
  WEB_SERVER_CONFIG_SUBSCRIPTION_OPTIONS,
} from "../connection/runtime";
import { environmentCatalog } from "../connection/catalog";
import { resolveShortcutCommand } from "../keybindings";
import { browserTraceUploadAtom } from "./browserTraceUpload";
import { primaryEnvironmentIdAtom } from "./primaryEnvironment";
import {
  createProviderLastCheckedAtAtom,
  createShortcutKeybindingsAtom,
  latestProviderCheckedAt,
  primaryRelayTracingAllowedAtom,
  providerManualRefreshStampAtom,
  serverEnvironment,
} from "./server";
import { environmentSession } from "./session";
import { environmentShell } from "./shell";

const PRIMARY = EnvironmentId.make("primary");
const A = EnvironmentId.make("a");
const B = EnvironmentId.make("b");

// The reporter's swap: Cmd+N opens a local thread instead of a regular one.
const SWAPPED: KeybindingRule[] = [{ key: "mod+n", command: "chat.newLocal" }];
const STALE: KeybindingRule[] = [{ key: "mod+n", command: "chat.newWithoutProject" }];

function config(
  rules: readonly KeybindingRule[],
  relayTracingAllowed?: boolean,
  serverTime?: string,
) {
  return {
    keybindings: compileResolvedKeybindingsConfig(rules),
    providers: [],
    // One switch for both: each follows the session's config in the same way.
    observability: {
      relayTracingAllowed,
      browserTraceUpload: { gzip: true, sampleRoutineSpans: relayTracingAllowed === true },
    },
    ...(serverTime === undefined ? {} : { serverTime }),
  } as unknown as ServerConfig;
}

function environment(phase: EnvironmentConnectionPhase, serverConfig: ServerConfig | null) {
  return { connection: { phase, error: null, traceId: null }, serverConfig };
}

type Environment = ReturnType<typeof environment>;

function makeHarness(input: {
  primaryEnvironmentId?: EnvironmentId | null;
  localEnvironmentId?: EnvironmentId | null;
  primaryConfig?: ServerConfig | null;
  environments?: ReadonlyArray<readonly [EnvironmentId, Environment]>;
}) {
  const primaryEnvironmentIdAtom = Atom.make(input.primaryEnvironmentId ?? null);
  const localEnvironmentIdAtom = Atom.make(input.localEnvironmentId ?? null);
  const primaryConfigAtom = Atom.make(input.primaryConfig ?? null);
  const environmentsAtom = Atom.make<ReadonlyMap<EnvironmentId, Environment>>(
    new Map(input.environments ?? []),
  );
  const keybindingsAtom = createShortcutKeybindingsAtom({
    primaryEnvironmentIdAtom,
    localEnvironmentIdAtom,
    primaryConfigAtom,
    environmentsAtom,
  });
  const registry = AtomRegistry.make();
  registries.push(registry);
  // Keep the atom mounted, like the shortcut handlers do.
  registry.subscribe(keybindingsAtom, () => {});
  return {
    registry,
    primaryEnvironmentIdAtom,
    primaryConfigAtom,
    environmentsAtom,
    keybindings: () => registry.get(keybindingsAtom),
    cmdN: () =>
      resolveShortcutCommand(
        { key: "n", metaKey: true, ctrlKey: false, shiftKey: false, altKey: false },
        registry.get(keybindingsAtom),
        { platform: "MacIntel" },
      ),
  };
}

const registries: AtomRegistry.AtomRegistry[] = [];
afterEach(() => {
  for (const registry of registries.splice(0)) registry.dispose();
});

describe("createShortcutKeybindingsAtom", () => {
  it("prefers this computer's connected environment without a primary", () => {
    const harness = makeHarness({
      localEnvironmentId: B,
      environments: [
        [A, environment("connected", config(STALE))],
        [B, environment("connected", config(SWAPPED))],
      ],
    });
    expect(harness.cmdN()).toBe("chat.newLocal");

    harness.registry.set(
      harness.environmentsAtom,
      new Map([
        [A, environment("connected", config(STALE))],
        [B, environment("offline", config(SWAPPED))],
      ]),
    );
    expect(harness.cmdN()).toBe("chat.newWithoutProject");
  });

  it("updates shortcuts from the first connected, configured environment without a primary", () => {
    const harness = makeHarness({});
    const aConfig = config(STALE);
    const bConfig = config(SWAPPED);
    const edited = config([{ key: "mod+n", command: "sidebar.toggle" }]);
    expect(harness.cmdN()).toBe("chat.new");

    // One mounted consumer follows config loading, edits, disconnects and reconnects.
    for (const [a, b, command] of [
      [environment("offline", aConfig), environment("connected", bConfig), "chat.newLocal"],
      [environment("connected", null), environment("connected", bConfig), "chat.newLocal"],
      [
        environment("connected", aConfig),
        environment("connected", bConfig),
        "chat.newWithoutProject",
      ],
      [environment("connected", edited), environment("connected", bConfig), "sidebar.toggle"],
      [environment("offline", edited), environment("connected", bConfig), "chat.newLocal"],
      [environment("offline", edited), environment("offline", bConfig), "chat.new"],
      [environment("reconnecting", edited), environment("offline", bConfig), "chat.new"],
      [
        environment("connected", aConfig),
        environment("offline", bConfig),
        "chat.newWithoutProject",
      ],
    ] as const) {
      harness.registry.set(
        harness.environmentsAtom,
        new Map([
          [A, a],
          [B, b],
        ]),
      );
      expect(harness.cmdN()).toBe(command);
    }
  });

  it("uses the primary config or defaults until the primary is removed", () => {
    const harness = makeHarness({
      environments: [[B, environment("connected", config(SWAPPED))]],
    });
    expect(harness.cmdN()).toBe("chat.newLocal");

    harness.registry.set(harness.primaryEnvironmentIdAtom, PRIMARY);
    expect(harness.cmdN()).toBe("chat.new");

    harness.registry.set(harness.primaryConfigAtom, config(STALE));
    expect(harness.cmdN()).toBe("chat.newWithoutProject");

    harness.registry.set(harness.primaryConfigAtom, null);
    expect(harness.cmdN()).toBe("chat.new");

    harness.registry.set(harness.primaryEnvironmentIdAtom, null);
    expect(harness.cmdN()).toBe("chat.newLocal");
  });

  it("produces identical shortcuts for overrides-only defaults, custom bindings, and unbinds", () => {
    const emptyOverrides = makeHarness({
      primaryEnvironmentId: PRIMARY,
      primaryConfig: config([]),
    });
    expect(emptyOverrides.keybindings()).toEqual(DEFAULT_RESOLVED_KEYBINDINGS);
    expect(emptyOverrides.cmdN()).toBe("chat.new");

    const unbindCmdN: KeybindingRule[] = [
      { key: "mod+n", command: "chat.new", when: "false" },
      { key: "mod+shift+o", command: "chat.new" },
    ];
    const resolvedFull = compileResolvedKeybindingsConfig([
      ...DEFAULT_KEYBINDINGS.filter((rule) => rule.command !== "chat.new"),
      ...unbindCmdN,
    ]);
    const overrides = extractKeybindingOverrides(resolvedFull);
    expect(overrides).toHaveLength(2);
    const withUnbind = makeHarness({
      primaryEnvironmentId: PRIMARY,
      primaryConfig: {
        ...config([]),
        keybindings: overrides,
      },
    });
    expect(withUnbind.cmdN()).toBeNull();
    expect(
      resolveShortcutCommand(
        { key: "o", metaKey: true, ctrlKey: false, shiftKey: true, altKey: false },
        withUnbind.keybindings(),
        { platform: "MacIntel" },
      ),
    ).toBe("chat.new");

    // Re-declaring default `thread.steerQueuedMessage` rules after `composer.sendAlternate` preserves
    // both `Mod+Shift+Enter` and `Ctrl+Enter` steer precedence under `composerRequiresModifier`.
    const reorderedSteerFull = compileResolvedKeybindingsConfig([
      ...DEFAULT_KEYBINDINGS.filter((rule) => rule.command !== "thread.steerQueuedMessage"),
      ...DEFAULT_KEYBINDINGS.filter((rule) => rule.command === "thread.steerQueuedMessage"),
    ]);
    const extractedSteer = extractKeybindingOverrides(reorderedSteerFull);
    expect(extractedSteer).toBe(reorderedSteerFull);
    const withReorderedSteer = makeHarness({
      primaryEnvironmentId: PRIMARY,
      primaryConfig: {
        ...config([]),
        keybindings: extractedSteer,
      },
    });
    for (const composerRequiresModifier of [false, true]) {
      for (const platform of ["MacIntel", "Win32"] as const) {
        const modifier = {
          metaKey: platform === "MacIntel",
          ctrlKey: platform !== "MacIntel",
        };
        expect(
          resolveShortcutCommand(
            { key: "Enter", ...modifier, shiftKey: true, altKey: false },
            withReorderedSteer.keybindings(),
            {
              platform,
              context: { composerFocus: true, turnRunning: true, composerRequiresModifier },
            },
          ),
        ).toBe("thread.steerQueuedMessage");
        expect(
          resolveShortcutCommand(
            { key: "Enter", ...modifier, shiftKey: true, altKey: false },
            withReorderedSteer.keybindings(),
            {
              platform,
              context: { composerFocus: true, turnRunning: false, composerRequiresModifier },
            },
          ),
        ).toBe("thread.steerQueuedMessage");
        expect(
          resolveShortcutCommand(
            { key: "Enter", metaKey: false, ctrlKey: true, shiftKey: false, altKey: false },
            withReorderedSteer.keybindings(),
            {
              platform,
              context: {
                composerFocus: true,
                editableFocus: true,
                composerEmpty: true,
                turnRunning: true,
                composerRequiresModifier,
              },
            },
          ),
        ).toBe("thread.steerQueuedMessage");
        expect(
          resolveShortcutCommand(
            { key: "Enter", metaKey: false, ctrlKey: true, shiftKey: false, altKey: false },
            withReorderedSteer.keybindings(),
            {
              platform,
              context: {
                composerFocus: true,
                editableFocus: true,
                composerEmpty: false,
                turnRunning: true,
                composerRequiresModifier,
              },
            },
          ),
        ).toBe(
          platform === "MacIntel"
            ? "thread.steerQueuedMessage"
            : composerRequiresModifier
              ? null
              : "composer.sendAlternate",
        );
        expect(
          resolveShortcutCommand(
            { key: "Enter", ...modifier, shiftKey: composerRequiresModifier, altKey: false },
            emptyOverrides.keybindings(),
            {
              platform,
              context: { composerFocus: true, turnRunning: false, composerRequiresModifier },
            },
          ),
        ).toBe("composer.sendAndNextThread");
      }
    }
  });
});

it("follows relay tracing and the trace upload policy from the primary session's own config", () => {
  const sessionConfig = Atom.make<ServerConfig | null>(null);
  using _session = vi
    .spyOn(environmentSession, "initialConfigValueAtom")
    .mockReturnValue(sessionConfig);
  using _connection = vi
    .spyOn(environmentCatalog, "stateAtom")
    .mockReturnValue(Atom.make(AsyncResult.success({ phase: "connected" })) as never);
  using _shell = vi
    .spyOn(environmentShell, "statusAtom")
    .mockReturnValue(Atom.make("live") as never);
  const projection = (allowed: boolean, source: "cache" | "live", serverTime?: string) => {
    const current = config([], allowed, serverTime);
    return AsyncResult.success({
      config: current,
      latestEvent: { version: 1 as const, type: "snapshot" as const, config: current },
      source,
    });
  };
  const stream = Atom.make(projection(true, "cache"));
  using _stream = vi.spyOn(serverEnvironment, "configProjection").mockReturnValue(stream);
  const registry = AtomRegistry.make({ initialValues: [[primaryEnvironmentIdAtom, PRIMARY]] });
  registries.push(registry);
  // Keep the atom mounted, like the app does.
  registry.subscribe(primaryRelayTracingAllowedAtom, () => {});
  registry.subscribe(browserTraceUploadAtom, () => {});
  // A session's server stamps its first snapshot; what the stream builds on it keeps the stamp.
  const session = (allowed: boolean | null, serverTime?: string) => () =>
    registry.set(sessionConfig, allowed === null ? null : config([], allowed, serverTime));
  const event = (allowed: boolean, serverTime?: string, source: "cache" | "live" = "live") => {
    const next = projection(allowed, source, serverTime);
    return () => registry.set(stream, next);
  };

  const steps: ReadonlyArray<readonly [string, () => void, boolean | null]> = [
    ["a cached config before any session", () => {}, null],
    ["a session that starts with tracing off", session(false, "t1"), false],
    ["its stream applies the session's snapshot", event(false, "t1"), false],
    ["Settings turns it on", event(true, "t1"), true],
    ["Settings turns it off", event(false, "t1"), false],
    ["Settings turns it on again", event(true, "t1"), true],
    // The config stream retains its last live value across a disconnect.
    ["the session ends", session(null), null],
    ["the next session starts with tracing off", session(false, "t2"), false],
    // The stream can still deliver an event it buffered for the last session.
    ["a buffered event of the last session arrives", event(true, "t1"), false],
    ["the session's own snapshot arrives", event(false, "t2"), false],
    ["that session's server turns it on", event(true, "t2"), true],
    ["that session's server turns it off", event(false, "t2"), false],
    ["the stream falls back to an older cached config", event(true, undefined, "cache"), false],
    ["a session that starts with tracing on", session(true, "t3"), true],
    ["its stream applies the session's snapshot", event(true, "t3"), true],
    ["Settings turns it off", event(false, "t3"), false],
    ["the session ends", session(null), null],
    // The stream can apply a session's snapshot and a change before its first config is seen.
    ["the next session's stream reports tracing turned on", event(true, "t4"), null],
    ["its first config, from before that change, arrives", session(false, "t4"), true],
    ["the session ends", session(null), null],
    ["a session starts with the last one's stream value", session(false, "t5"), false],
    ["the session ends", session(null), null],
    // Without a stamp nothing ties the stream to the session, so its first config stands.
    ["a session whose server sends no stamp starts", session(false), false],
    ["its stream reports tracing on", event(true), false],
  ];
  expect(
    steps.map(([step, apply]) => {
      apply();
      return [
        step,
        registry.get(primaryRelayTracingAllowedAtom),
        // Settings can add or remove a collector while connected, and sampling follows it.
        registry.get(browserTraceUploadAtom)?.sampleRoutineSpans ?? null,
      ];
    }),
  ).toEqual(steps.map(([step, , answer]) => [step, answer, answer]));
});

describe("web server config subscription options", () => {
  it("enables on-demand provider catalogs, digests, and status deltas for web and desktop", () => {
    expect(WEB_SERVER_CONFIG_SUBSCRIPTION_OPTIONS).toMatchObject({
      usageLimitSources: true,
      hostPressure: true,
      usageLimitsCommand: true,
      providerCatalogsOnDemand: true,
      providerCatalogDigests: true,
      providerStatusDeltas: true,
    });
  });

  it("subscribes to environmentThemes only for the primary target unless desktop local env is disabled", () => {
    const primaryTarget = new PrimaryConnectionTarget({
      environmentId: PRIMARY,
      label: "Local",
      httpBaseUrl: "http://127.0.0.1:3773",
      wsBaseUrl: "ws://127.0.0.1:3773",
    });
    const bearerTarget = new BearerConnectionTarget({
      environmentId: A,
      label: "Remote LAN",
      connectionId: "bearer:remote",
    });
    const relayTarget = new RelayConnectionTarget({
      environmentId: B,
      label: "Remote Relay",
    });

    expect(shouldSubscribeEnvironmentThemes(primaryTarget)).toBe(true);
    expect(shouldSubscribeEnvironmentThemes(bearerTarget)).toBe(false);
    expect(shouldSubscribeEnvironmentThemes(relayTarget)).toBe(false);

    vi.stubGlobal("window", {
      desktopBridge: { getLocalEnvironmentEnabled: () => false },
    });
    try {
      expect(shouldSubscribeEnvironmentThemes(primaryTarget)).toBe(true);
      expect(shouldSubscribeEnvironmentThemes(bearerTarget)).toBe(true);
      expect(shouldSubscribeEnvironmentThemes(relayTarget)).toBe(true);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("provider last checked timestamp", () => {
  it("reflects manual refresh when server checkedAt stays unchanged and yields to newer server updates", () => {
    const registry = AtomRegistry.make();
    const providersAtom = Atom.make<ReadonlyArray<{ readonly checkedAt: string }> | null>([
      { checkedAt: "2026-10-25T00:00:00.000Z" },
      { checkedAt: "2026-10-25T01:00:00.000Z" },
    ]);
    const manualStampAtom = providerManualRefreshStampAtom(A);
    const lastCheckedAtAtom = createProviderLastCheckedAtAtom(providersAtom, manualStampAtom);

    expect(registry.get(lastCheckedAtAtom)).toBe("2026-10-25T01:00:00.000Z");

    const beforeRefresh = latestProviderCheckedAt(registry.get(providersAtom) ?? []);
    registry.set(manualStampAtom, {
      refreshedAt: "2026-10-25T04:00:00.000Z",
      serverCheckedAt: beforeRefresh,
    });
    expect(registry.get(lastCheckedAtAtom)).toBe("2026-10-25T04:00:00.000Z");

    // Survives Settings unmount/remount while serverCheckedAt is unchanged.
    const unmount = registry.subscribe(lastCheckedAtAtom, () => {});
    unmount();
    expect(registry.get(lastCheckedAtAtom)).toBe("2026-10-25T04:00:00.000Z");

    // A later manual refresh while serverCheckedAt is still unchanged advances the label again.
    registry.set(manualStampAtom, {
      refreshedAt: "2026-10-25T04:20:00.000Z",
      serverCheckedAt: beforeRefresh,
    });
    expect(registry.get(lastCheckedAtAtom)).toBe("2026-10-25T04:20:00.000Z");

    // Once a real provider change pushes a new server checkedAt, prefer the authoritative server stamp.
    registry.set(providersAtom, [
      { checkedAt: "2026-10-25T00:00:00.000Z" },
      { checkedAt: "2026-10-25T04:25:00.000Z" },
    ]);
    expect(registry.get(lastCheckedAtAtom)).toBe("2026-10-25T04:25:00.000Z");

    // A manual stamp recorded on completion after a concurrent push uses the latest serverCheckedAt
    // without stepping backwards if the server clock is ahead of the client clock.
    const latestOnSuccess = latestProviderCheckedAt(registry.get(providersAtom) ?? []);
    registry.set(manualStampAtom, {
      refreshedAt: "2026-10-25T04:24:00.000Z",
      serverCheckedAt: latestOnSuccess,
    });
    expect(registry.get(lastCheckedAtAtom)).toBe("2026-10-25T04:25:00.000Z");

    registry.set(manualStampAtom, {
      refreshedAt: "2026-10-25T04:30:00.000Z",
      serverCheckedAt: latestOnSuccess,
    });
    expect(registry.get(lastCheckedAtAtom)).toBe("2026-10-25T04:30:00.000Z");

    registry.set(providersAtom, []);
    expect(registry.get(lastCheckedAtAtom)).toBeNull();
  });
});

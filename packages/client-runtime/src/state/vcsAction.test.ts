import { vi } from "vite-plus/test";
import {
  EnvironmentId,
  AuthOrchestrationReadScope,
  AuthSourceControlWriteScope,
  ThreadId,
  ProjectId,
  WS_METHODS,
  type GitActionProgressEvent,
  type GitRunStackedActionInput,
  type GitRunStackedActionResult,
} from "@t3tools/contracts";
import { describe, expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import * as Persistence from "../platform/persistence.ts";
import type { WsRpcProtocolClient } from "../rpc/protocol.ts";
import type { RpcSession } from "../rpc/session.ts";
import { runAtomCommand, type AtomCommandResult } from "./runtime.ts";
import {
  applyVcsActionProgressEvent,
  type BeginVcsActionInput,
  beginVcsActionState,
  consumeVcsActionProgress,
  createVcsActionManager,
  createVcsActionTransportId,
  EMPTY_VCS_ACTION_STATE,
  normalizeVcsActionProgressEvent,
  parseVcsActionTargetKey,
  VcsActionMissingTerminalEventError,
  VcsActionRemoteFailureError,
  VcsActionTargetKeyParseError,
  type VcsActionState,
} from "./vcsAction.ts";
import { vcsCommandConcurrency, vcsCommandScheduler } from "./vcsCommandScheduler.ts";
import { vcsRefsCacheStateAtom } from "./vcsRefInvalidation.ts";

const actionId = "action-123";
const action = "commit_push" as const;
const cwd = "/repo";
const environmentId = EnvironmentId.make("environment-1");
const result: GitRunStackedActionResult = {
  action,
  branch: {
    status: "skipped_not_requested",
  },
  commit: {
    status: "created",
    commitSha: "abc123",
    subject: "Test commit",
  },
  push: {
    status: "pushed",
    branch: "feature",
  },
  pr: {
    status: "skipped_not_requested",
  },
  toast: {
    title: "Changes pushed",
    cta: {
      kind: "none",
    },
  },
};

const target = new PrimaryConnectionTarget({
  environmentId,
  label: "Test environment",
  httpBaseUrl: "https://environment.example.test",
  wsBaseUrl: "wss://environment.example.test",
});

function session(client: WsRpcProtocolClient): RpcSession {
  return {
    client,
    initialConfig: Effect.never,
    subscribeServerConfig: (input = {}) => client.subscribeServerConfig(input),
    ready: Effect.void,
    probe: Effect.void,
    inboundFrames: Effect.succeed(0),
    closed: Effect.never,
  };
}

function progress<T extends GitActionProgressEvent>(event: T): T {
  return event;
}

function cacheStore(onClearVcsRefs: (environmentId: EnvironmentId) => void) {
  return Persistence.EnvironmentCacheStore.of({
    loadShell: () => Effect.succeedNone,
    saveShell: () => Effect.void,
    loadThread: () => Effect.succeedNone,
    saveThread: () => Effect.void,
    removeThread: () => Effect.void,
    loadServerConfig: () => Effect.succeedNone,
    saveServerConfig: () => Effect.void,
    loadVcsRefs: () => Effect.succeedNone,
    saveVcsRefs: () => Effect.void,
    removeVcsRefs: () => Effect.void,
    clearVcsRefs: (environmentId) => Effect.sync(() => onClearVcsRefs(environmentId)),
    clear: () => Effect.void,
  });
}

function stackedActionRuntime(
  client: WsRpcProtocolClient,
  onClearVcsRefs: (environmentId: EnvironmentId) => void = () => {},
) {
  return Effect.gen(function* () {
    const connectionState: SupervisorConnectionState = {
      ...AVAILABLE_CONNECTION_STATE,
      desired: true,
      network: "online",
      phase: "connected",
      attempt: 1,
      generation: 1,
    };
    const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
      target,
      state: yield* SubscriptionRef.make(connectionState),
      session: yield* SubscriptionRef.make(Option.some(session(client))),
      prepared: yield* SubscriptionRef.make(Option.none<PreparedConnection>()),
      connect: Effect.void,
      disconnect: Effect.void,
      retryNow: Effect.void,
    } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
    const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (
      _environmentId,
      effect,
    ) => Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
    const runStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["runStream"] = (
      _environmentId,
      stream,
    ) => Stream.provideService(stream, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
    const environmentRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
      run,
      runStream,
    } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
    return Atom.runtime(
      Layer.merge(
        Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
        Layer.succeed(Persistence.EnvironmentCacheStore, cacheStore(onClearVcsRefs)),
      ),
    );
  });
}

const queuedActionLane = Effect.gen(function* () {
  const targetKey = { environmentId, cwd };
  const rpcInputs = new Array<GitRunStackedActionInput>();
  const finishGates = new Map<
    string,
    { entered: Deferred.Deferred<void>; finish: Deferred.Deferred<void> }
  >();
  const client = {
    [WS_METHODS.gitRunStackedAction]: (input: GitRunStackedActionInput) => {
      rpcInputs.push(input);
      const gate = finishGates.get(input.actionId);
      return Stream.make(
        progress({
          kind: "phase_started",
          actionId: input.actionId,
          cwd,
          action,
          phase: "commit",
          label: "Committing...",
        }),
      ).pipe(
        Stream.concat(
          gate === undefined
            ? Stream.empty
            : Stream.fromEffect(
                Deferred.succeed(gate.entered, undefined).pipe(
                  Effect.andThen(Deferred.await(gate.finish)),
                ),
              ).pipe(Stream.drain),
        ),
        Stream.concat(
          Stream.make(
            progress({ kind: "action_finished", actionId: input.actionId, cwd, action, result }),
          ),
        ),
      );
    },
  } as unknown as WsRpcProtocolClient;
  const manager = createVcsActionManager(yield* stackedActionRuntime(client));
  const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (registry) =>
    Effect.sync(() => registry.dispose()),
  );
  const schedule = <A>(effect: Effect.Effect<A>) =>
    vcsCommandScheduler.schedule(
      registry,
      vcsCommandConcurrency,
      { environmentId, input: { cwd } },
      effect,
    );
  return {
    rpcInputs,
    state: () => registry.get(manager.stateAtom(targetKey)),
    // Takes the next turn in the repository's lane, as a status refresh does, until released.
    holdStatus: Effect.gen(function* () {
      const release = yield* Deferred.make<void>();
      yield* schedule(Deferred.await(release)).pipe(Effect.forkChild({ startImmediately: true }));
      return Deferred.succeed(release, undefined);
    }),
    drain: schedule(Effect.void),
    // The action's RPC stops after its first phase until released; resolves once it got there.
    holdFinish: (id: string) =>
      Effect.gen(function* () {
        const gate = {
          entered: yield* Deferred.make<void>(),
          finish: yield* Deferred.make<void>(),
        };
        finishGates.set(createVcsActionTransportId(targetKey, id), gate);
        return {
          entered: Deferred.await(gate.entered),
          release: Deferred.succeed(gate.finish, undefined),
        };
      }),
    subscribe: (listener: (state: VcsActionState) => void) =>
      registry.subscribe(manager.stateAtom(targetKey), listener),
    track: <A, E>(input: BeginVcsActionInput, run: () => Promise<AtomCommandResult<A, E>>) =>
      manager.track(registry, targetKey, input, run),
    run: (id: string) =>
      manager.runStackedAction(targetKey).run(registry, { actionId: id, action }),
    start: (id: string) =>
      manager
        .runStackedAction(targetKey)
        .run(registry, { actionId: id, action })
        .pipe(Effect.forkChild({ startImmediately: true })),
  };
});

describe("vcsActionState", () => {
  it("preserves malformed target key diagnostics and the native cause without copying the key", () => {
    const key = "not-json-with-credential=do-not-log";
    let error: unknown;

    try {
      parseVcsActionTargetKey(key);
    } catch (cause) {
      error = cause;
    }

    expect(error).toBeInstanceOf(VcsActionTargetKeyParseError);
    expect(error).toMatchObject({ keyLength: key.length, cause: expect.any(SyntaxError) });
    expect(error).not.toHaveProperty("key");
    expect((error as Error).message).not.toContain(key);
  });

  it("projects phase and hook progress without owning the async operation", () => {
    const initial = beginVcsActionState({
      operation: "run_change_request",
      label: "Running source control action",
      actionId,
    });
    const phase = applyVcsActionProgressEvent(
      initial,
      progress({
        actionId,
        action,
        cwd,
        kind: "phase_started",
        phase: "commit",
        label: "Committing...",
      }),
    );
    const hook = applyVcsActionProgressEvent(
      phase,
      progress({
        actionId,
        action,
        cwd,
        kind: "hook_started",
        hookName: "post-commit",
      }),
    );
    const output = applyVcsActionProgressEvent(
      hook,
      progress({
        actionId,
        action,
        cwd,
        kind: "hook_output",
        hookName: "post-commit",
        stream: "stdout",
        text: "hook output",
      }),
    );
    const finished = applyVcsActionProgressEvent(
      output,
      progress({
        actionId,
        action,
        cwd,
        kind: "hook_finished",
        hookName: "post-commit",
        exitCode: 0,
        durationMs: 12,
      }),
    );

    expect(phase).toMatchObject({
      isRunning: true,
      currentLabel: "Committing...",
      currentPhaseLabel: "Committing...",
    });
    expect(output).toMatchObject({
      currentLabel: "Running post-commit...",
      hookName: "post-commit",
      lastOutputLine: "hook output",
    });
    expect(finished).toMatchObject({
      currentLabel: "Committing...",
      hookName: null,
      lastOutputLine: null,
    });
  });

  it("ignores progress after a newer action owns the target", () => {
    const current = beginVcsActionState({
      operation: "pull",
      label: "Pulling latest changes",
      actionId: "newer-action",
    });

    expect(
      applyVcsActionProgressEvent(
        current,
        progress({
          actionId,
          action,
          cwd,
          kind: "phase_started",
          phase: "push",
          label: "Pushing...",
        }),
      ),
    ).toBe(current);
  });

  it("normalizes progress only for the matching environment-scoped action", () => {
    const target = { environmentId, cwd };
    const otherTarget = {
      environmentId: EnvironmentId.make("environment-2"),
      cwd,
    };
    const transportActionId = createVcsActionTransportId(target, actionId);
    const event = progress({
      actionId: createVcsActionTransportId(otherTarget, actionId),
      action,
      cwd,
      kind: "phase_started",
      phase: "push",
      label: "Pushing...",
    });

    expect(normalizeVcsActionProgressEvent(target, transportActionId, actionId, event)).toBeNull();
    expect(
      normalizeVcsActionProgressEvent(target, transportActionId, actionId, {
        ...event,
        actionId: transportActionId,
      }),
    ).toEqual({
      ...event,
      actionId,
    });
  });

  it.effect("consumes progress through the terminal event and returns its result", () =>
    Effect.gen(function* () {
      const target = { environmentId, cwd };
      const transportActionId = createVcsActionTransportId(target, actionId);
      const observed: GitActionProgressEvent[] = [];
      const events: GitActionProgressEvent[] = [
        {
          actionId: "unrelated-action",
          action,
          cwd,
          kind: "phase_started",
          phase: "commit",
          label: "Ignored",
        },
        {
          actionId: transportActionId,
          action,
          cwd,
          kind: "phase_started",
          phase: "push",
          label: "Pushing...",
        },
        {
          actionId: transportActionId,
          action,
          cwd,
          kind: "action_finished",
          result,
        },
      ];

      const actual = yield* consumeVcsActionProgress(Stream.fromIterable(events), {
        target,
        transportActionId,
        actionId,
        action,
        onProgress: (event) =>
          Effect.sync(() => {
            observed.push(event);
          }),
      });

      expect(actual).toEqual(result);
      expect(observed.map((event) => event.actionId)).toEqual([actionId, actionId]);
      expect(observed.map((event) => event.kind)).toEqual(["phase_started", "action_finished"]);
    }),
  );

  it.effect("retains structural remote failure context without copying the remote payload", () =>
    Effect.gen(function* () {
      const target = { environmentId, cwd };
      const transportActionId = createVcsActionTransportId(target, actionId);
      const remoteMessage = "The remote rejected the push with credential=do-not-log.";
      const error = yield* consumeVcsActionProgress(
        Stream.fromIterable<GitActionProgressEvent>([
          {
            actionId: transportActionId,
            action,
            cwd,
            kind: "action_failed",
            phase: "push",
            message: remoteMessage,
          },
        ]),
        {
          target,
          transportActionId,
          actionId,
          action,
          onProgress: () => Effect.void,
        },
      ).pipe(Effect.flip);

      expect(error).toBeInstanceOf(VcsActionRemoteFailureError);
      expect(error).toMatchObject({
        actionId,
        transportActionId,
        action,
        environmentId,
        cwd,
        phase: "push",
        remoteMessageLength: remoteMessage.length,
      });
      expect(error).not.toHaveProperty("detail");
      expect(error.message).toBe("Source control action 'commit_push' failed during push.");
      expect(error.message).not.toContain(remoteMessage);
    }),
  );

  it.effect("reports a missing terminal event as a protocol failure", () =>
    Effect.gen(function* () {
      const target = { environmentId, cwd };
      const transportActionId = createVcsActionTransportId(target, actionId);
      const error = yield* consumeVcsActionProgress(
        Stream.fromIterable<GitActionProgressEvent>([
          {
            actionId: transportActionId,
            action,
            cwd,
            kind: "phase_started",
            phase: "commit",
            label: "Committing...",
          },
        ]),
        {
          target,
          transportActionId,
          actionId,
          action,
          onProgress: () => Effect.void,
        },
      ).pipe(Effect.flip);

      expect(error).toBeInstanceOf(VcsActionMissingTerminalEventError);
      expect(error).toMatchObject({
        actionId,
        transportActionId,
        action,
        environmentId,
        cwd,
      });
      expect(error.message).toBe(
        "Source control action 'commit_push' ended without a terminal result.",
      );
    }),
  );

  it("tracks finite mutations without letting an older completion clear newer state", async () => {
    const runtime = Atom.runtime(Layer.empty) as unknown as Atom.AtomRuntime<
      EnvironmentRegistry.EnvironmentRegistry | Persistence.EnvironmentCacheStore,
      never
    >;
    const manager = createVcsActionManager(runtime);
    const registry = AtomRegistry.make();
    const target = { environmentId, cwd };
    let finishFirst!: () => void;
    let failSecond!: (error: Error) => void;
    const firstAction = new Promise<AtomCommandResult<void, never>>((resolve) => {
      finishFirst = () => resolve(AsyncResult.success(undefined));
    });
    const secondAction = new Promise<AtomCommandResult<void, Error>>((resolve) => {
      failSecond = (error) => resolve(AsyncResult.failure(Cause.fail(error)));
    });

    const first = manager.track(
      registry,
      target,
      { operation: "pull", label: "Pulling latest changes" },
      () => firstAction,
    );
    const firstActionId = registry.get(manager.stateAtom(target)).actionId;
    const second = manager.track(
      registry,
      target,
      { operation: "switch_ref", label: "Switching branch" },
      () => secondAction,
    );
    const secondActionId = registry.get(manager.stateAtom(target)).actionId;

    finishFirst();
    await first;
    expect(registry.get(manager.stateAtom(target))).toMatchObject({
      actionId: secondActionId,
      isRunning: true,
      operation: "switch_ref",
    });
    expect(secondActionId).not.toBe(firstActionId);

    failSecond(new Error("switch failed"));
    const secondFailure = await second;
    expect(AsyncResult.isFailure(secondFailure)).toBe(true);
    expect(registry.get(manager.stateAtom(target))).toMatchObject({
      actionId: secondActionId,
      error: "switch failed",
      isRunning: false,
      operation: "switch_ref",
    });

    registry.dispose();
  });

  it.effect("invalidates persisted refs after successful and failed stacked actions", () =>
    Effect.gen(function* () {
      const targetKey = { environmentId, cwd };
      const successfulActionId = "invalidate-success";
      const failedActionId = "invalidate-failure";
      const interruptedActionId = "invalidate-interrupted";
      const successfulTransportActionId = createVcsActionTransportId(targetKey, successfulActionId);
      const failedTransportActionId = createVcsActionTransportId(targetKey, failedActionId);
      const interruptedTransportActionId = createVcsActionTransportId(
        targetKey,
        interruptedActionId,
      );
      const rpcInputs = new Array<GitRunStackedActionInput>();
      const client = {
        [WS_METHODS.gitRunStackedAction]: (input: GitRunStackedActionInput) =>
          (rpcInputs.push(input), input.actionId === successfulTransportActionId)
            ? Stream.make(
                progress({
                  kind: "action_finished",
                  actionId: successfulTransportActionId,
                  cwd,
                  action,
                  result,
                }),
              )
            : input.actionId === interruptedTransportActionId
              ? Stream.fromEffect(Effect.interrupt)
              : Stream.make(
                  progress({
                    kind: "action_failed",
                    actionId: failedTransportActionId,
                    cwd,
                    action,
                    phase: "push",
                    message: "push failed after creating the branch",
                  }),
                ),
      } as unknown as WsRpcProtocolClient;
      const removed = new Array<string>();
      const runtime = yield* stackedActionRuntime(client, (removedEnvironmentId) => {
        removed.push(`${removedEnvironmentId}:*`);
      });
      const manager = createVcsActionManager(runtime);
      const registry = yield* Effect.acquireRelease(Effect.sync(AtomRegistry.make), (registry) =>
        Effect.sync(() => registry.dispose()),
      );
      const state = vcsRefsCacheStateAtom({ environmentId });

      expect(registry.get(state).revision).toBe(0);
      const threadId = ThreadId.make("thread-stacked-action");
      const projectId = ProjectId.make("project-stacked-action");
      const successfulResult = yield* Effect.promise(() =>
        runAtomCommand(
          registry,
          manager.runStackedAction(targetKey),
          {
            actionId: successfulActionId,
            action,
            threadId,
            projectId,
          },
          { reportFailure: false, reportDefect: false },
        ),
      );

      expect(AsyncResult.isSuccess(successfulResult)).toBe(true);
      expect(registry.get(manager.stateAtom(targetKey))).toEqual(EMPTY_VCS_ACTION_STATE);
      expect(registry.get(state).revision).toBe(1);
      expect(removed).toEqual([`${environmentId}:*`]);
      expect(rpcInputs).toEqual([
        { actionId: successfulTransportActionId, cwd, action, threadId, projectId },
      ]);

      const failedResult = yield* Effect.promise(() =>
        runAtomCommand(
          registry,
          manager.runStackedAction(targetKey),
          {
            actionId: failedActionId,
            action,
          },
          { reportFailure: false, reportDefect: false },
        ),
      );

      expect(AsyncResult.isFailure(failedResult)).toBe(true);
      expect(registry.get(manager.stateAtom(targetKey))).toMatchObject({
        isRunning: false,
        operation: "run_change_request",
        actionId: failedActionId,
        error: "Source control action 'commit_push' failed during push.",
      });
      expect(registry.get(state).revision).toBe(2);
      expect(removed).toEqual([`${environmentId}:*`, `${environmentId}:*`]);

      const interruptedResult = yield* Effect.promise(() =>
        runAtomCommand(
          registry,
          manager.runStackedAction(targetKey),
          {
            actionId: interruptedActionId,
            action,
          },
          { reportFailure: false, reportDefect: false },
        ),
      );

      expect(AsyncResult.isFailure(interruptedResult)).toBe(true);
      if (AsyncResult.isFailure(interruptedResult)) {
        expect(Cause.hasInterruptsOnly(interruptedResult.cause)).toBe(true);
      }
      expect(registry.get(manager.stateAtom(targetKey))).toEqual(EMPTY_VCS_ACTION_STATE);
      expect(registry.get(state).revision).toBe(3);
      expect(removed).toEqual([`${environmentId}:*`, `${environmentId}:*`, `${environmentId}:*`]);
    }),
  );

  it.effect("shows a stacked action as running while it waits behind a status refresh", () =>
    Effect.gen(function* () {
      const lane = yield* queuedActionLane;

      const releaseFirst = yield* lane.holdStatus;
      const queued = yield* lane.start("queued-action");
      expect(lane.state()).toMatchObject({
        isRunning: true,
        operation: "run_change_request",
        actionId: "queued-action",
        currentLabel: "Running source control action",
      });
      expect(lane.rpcInputs).toEqual([]);

      yield* releaseFirst;
      expect(yield* Fiber.join(queued)).toEqual(result);
      expect(lane.rpcInputs).toHaveLength(1);
      expect(lane.state()).toEqual(EMPTY_VCS_ACTION_STATE);

      const releaseSecond = yield* lane.holdStatus;
      const abandoned = yield* lane.start("abandoned-action");
      expect(lane.state()).toMatchObject({ isRunning: true, actionId: "abandoned-action" });
      yield* Fiber.interrupt(abandoned);
      expect(lane.state()).toEqual(EMPTY_VCS_ACTION_STATE);
      yield* releaseSecond;
      yield* lane.drain;
      expect(lane.rpcInputs).toHaveLength(1);
    }),
  );

  it.effect("leaves the progress to the newest action when an older queued one ends", () =>
    Effect.gen(function* () {
      const lane = yield* queuedActionLane;

      const releaseFirst = yield* lane.holdStatus;
      const older = yield* lane.start("older");
      const newer = yield* lane.start("newer");
      expect(lane.state()).toMatchObject({ isRunning: true, actionId: "newer" });
      yield* Fiber.interrupt(older);
      expect(lane.state()).toMatchObject({ isRunning: true, actionId: "newer" });
      yield* releaseFirst;
      expect(yield* Fiber.join(newer)).toEqual(result);
      expect(lane.state()).toEqual(EMPTY_VCS_ACTION_STATE);

      const releaseRetries = yield* lane.holdStatus;
      const firstTry = yield* lane.start("retry");
      const secondTry = yield* lane.start("retry");
      yield* Fiber.interrupt(firstTry);
      expect(lane.state()).toMatchObject({ isRunning: true, actionId: "retry" });
      yield* releaseRetries;
      expect(yield* Fiber.join(secondTry)).toEqual(result);
      expect(lane.state()).toEqual(EMPTY_VCS_ACTION_STATE);

      const releaseReruns = yield* lane.holdStatus;
      const reused = lane.run("reused");
      const fork = <A, E>(effect: Effect.Effect<A, E>) =>
        effect.pipe(Effect.forkChild({ startImmediately: true }));
      const firstRun = yield* fork(reused);
      const between = yield* lane.start("between");
      const secondRun = yield* fork(reused);
      yield* Fiber.interrupt(secondRun);
      expect(lane.state()).toMatchObject({ isRunning: true, actionId: "between" });
      yield* releaseReruns;
      yield* Fiber.join(firstRun);
      yield* Fiber.join(between);
      expect(lane.state()).toEqual(EMPTY_VCS_ACTION_STATE);

      const commit = yield* lane.holdFinish("running");
      const running = yield* lane.start("running");
      yield* commit.entered;
      const cancelled = yield* lane.start("cancelled");
      expect(lane.state()).toMatchObject({ isRunning: true, actionId: "cancelled" });
      yield* Fiber.interrupt(cancelled);
      expect(lane.state()).toMatchObject({
        isRunning: true,
        actionId: "running",
        currentLabel: "Committing...",
      });
      yield* commit.release;
      expect(yield* Fiber.join(running)).toEqual(result);
      expect(lane.state()).toEqual(EMPTY_VCS_ACTION_STATE);

      const releaseLane = yield* lane.holdStatus;
      const first = yield* lane.start("first");
      const releaseBetween = yield* lane.holdStatus;
      const second = yield* lane.start("second");
      yield* releaseLane;
      expect(yield* Fiber.join(first)).toEqual(result);
      expect(lane.state()).toMatchObject({ isRunning: true, actionId: "second" });
      yield* releaseBetween;
      expect(yield* Fiber.join(second)).toEqual(result);
      expect(lane.state()).toEqual(EMPTY_VCS_ACTION_STATE);
    }),
  );

  it.effect("settles the progress when the action is interrupted right after it shows", () =>
    Effect.gen(function* () {
      const lane = yield* queuedActionLane;
      const releaseLane = yield* lane.holdStatus;
      const shownRunning = new Array<boolean>();
      let fiber: Fiber.Fiber<GitRunStackedActionResult, unknown> | undefined;
      const unsubscribe = lane.subscribe((state) => {
        shownRunning.push(state.isRunning);
        if (state.isRunning) fiber?.interruptUnsafe();
      });
      fiber = yield* lane.run("interrupted").pipe(Effect.forkChild);
      const exit = yield* Fiber.await(fiber);
      unsubscribe();
      expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(true);
      expect(shownRunning).toEqual([true, false]);
      expect(lane.state()).toEqual(EMPTY_VCS_ACTION_STATE);
      yield* releaseLane;
    }),
  );

  it.effect("keeps a running tracked operation's progress while a stacked action waits", () =>
    Effect.gen(function* () {
      const lane = yield* queuedActionLane;
      const releaseLane = yield* lane.holdStatus;
      let finishPull!: () => void;
      const pull = lane.track(
        { operation: "pull", label: "Pulling latest changes" },
        () =>
          new Promise<AtomCommandResult<void, never>>((resolve) => {
            finishPull = () => resolve(AsyncResult.success(undefined));
          }),
      );
      const queued = yield* lane.start("queued");
      expect(lane.state()).toMatchObject({ isRunning: true, operation: "pull" });
      yield* Fiber.interrupt(queued);
      expect(lane.state()).toMatchObject({ isRunning: true, operation: "pull" });
      const commit = yield* lane.holdFinish("next");
      const next = yield* lane.start("next");
      finishPull();
      yield* Effect.promise(() => pull);
      yield* releaseLane;
      yield* commit.entered;
      expect(lane.state()).toMatchObject({
        isRunning: true,
        actionId: "next",
        currentLabel: "Committing...",
      });
      yield* commit.release;
      yield* Fiber.join(next);
      expect(lane.state()).toEqual(EMPTY_VCS_ACTION_STATE);
    }),
  );

  it("fails the progress when the runtime defects before the action runs", async () => {
    const runtime = Atom.runtime(
      Layer.effectDiscard(Effect.die(new Error("layer init defect"))),
    ) as unknown as Atom.AtomRuntime<
      EnvironmentRegistry.EnvironmentRegistry | Persistence.EnvironmentCacheStore,
      never
    >;
    const manager = createVcsActionManager(runtime);
    const registry = AtomRegistry.make();
    const target = { environmentId, cwd };

    const outcome = await runAtomCommand(
      registry,
      manager.runStackedAction(target),
      { actionId, action },
      { reportFailure: false, reportDefect: false },
    );

    expect(AsyncResult.isFailure(outcome)).toBe(true);
    expect(registry.get(manager.stateAtom(target))).toMatchObject({
      isRunning: false,
      actionId,
      error: "layer init defect",
    });
    registry.dispose();
  });
});

vi.mock("./session.ts", () => ({
  createEnvironmentSessionAtoms: () => ({ sessionStateAtom: grantedSessions }),
}));
const grantedSessions = Atom.family((_id: EnvironmentId) =>
  Atom.make(
    AsyncResult.success({
      authenticated: true,
      auth: {
        policy: "remote-reachable",
        bootstrapMethods: [],
        sessionMethods: [],
        sessionCookieName: "test",
      },
      scopes: [AuthOrchestrationReadScope, AuthSourceControlWriteScope],
    }),
  ),
);

import { assert, describe, it } from "@effect/vitest";
import { PlanId, type RuntimeMode, type ThreadId } from "@t3tools/contracts";
import { buildPlanImplementationPrompt } from "@t3tools/shared/proposedPlanText";
import * as Effect from "effect/Effect";

import { Provider, Story, Thread } from "./story/Story.ts";
import type { CommandBuilder } from "./story/ThreadCommands.ts";

const PLAN = { id: "plan-1", kind: "proposed_plan", markdown: "# Add the clock" } as const;

/** Implement, as the client sends it: the plan and the checkout the user confirmed it for. */
const implement = (threadId: ThreadId): CommandBuilder => ({
  _tag: "CommandBuilder",
  label: `implement ${PLAN.id}`,
  threadId,
  build: (ctx, tid) =>
    Effect.succeed({
      type: "message.dispatch",
      commandId: ctx.nextCommandId("implement"),
      threadId: tid,
      messageId: ctx.nextMessageId("implement"),
      text: buildPlanImplementationPrompt(PLAN.markdown),
      attachments: [],
      dispatchMode: { type: "start_immediately" },
      createdBy: "user",
      creationSource: "web",
      sourcePlanRef: {
        threadId: tid,
        planId: PlanId.make(PLAN.id),
        implementationRuntimeMode: "full-access",
        expectedSource: {
          projectId: ctx.defaultProjectId,
          branch: null,
          worktreePath: null,
          runtimeMode: "full-access",
        },
      },
    }),
});

const setRuntimeMode = (threadId: ThreadId, runtimeMode: RuntimeMode): CommandBuilder => ({
  _tag: "CommandBuilder",
  label: `thread.runtime-mode.set (${runtimeMode})`,
  threadId,
  build: (ctx, tid) =>
    Effect.succeed({
      type: "thread.runtime-mode.set",
      commandId: ctx.nextCommandId("runtime-mode"),
      threadId: tid,
      runtimeMode,
    }),
});

const proposedPlan = (threadId: ThreadId) => [
  Story.when(Thread.create(threadId, { interactionMode: "plan" })),
  Story.when(Thread.send(threadId, "Plan a clock")),
  Story.turnStarts(threadId),
  Story.emit(Provider.plan(threadId, PLAN)),
  Story.emit(Provider.turnCompleted(threadId)),
  Story.runs(threadId, ["completed"]),
];

// Atelier fork: what Plan mode adds to a turn's start.
describe("ProviderTurnStartServiceV2 in Plan mode", () => {
  const story = Story.make({ name: "atelier-plan-turn-start" });

  it.effect(
    "asks the provider to plan the submitted task and keeps the user's original words in history",
    () => {
      const t1 = Thread.ref("plan-request");
      const text = "Ask an agent to display the time with Python";
      return story(
        Story.when(Thread.create(t1, { interactionMode: "plan" })),
        Story.when(Thread.send(t1, text)),
        Story.turnStarts(
          t1,
          /^Ask an agent to display the time with Python\n\n\[Plan mode selected\]/,
        ),
        Story.projection(t1, (p) =>
          assert.deepEqual(
            p.messages.filter((message) => message.role === "user").map((message) => message.text),
            [text],
          ),
        ),
      );
    },
  );

  it.effect("starts the implementation in the checkout and access mode the user confirmed", () => {
    const t1 = Thread.ref("plan-implemented");
    return story(
      ...proposedPlan(t1),
      Story.when(implement(t1)),
      Story.turnStarts(t1, buildPlanImplementationPrompt(PLAN.markdown)),
      Story.runs(t1, ["completed", "running"]),
    );
  });

  it.effect(
    "lets a steering restart continue an implementation after the access mode changed",
    () => {
      const t1 = Thread.ref("plan-steering-restart");
      return story(
        ...proposedPlan(t1),
        Story.when(implement(t1)),
        Story.turnStarts(t1, buildPlanImplementationPrompt(PLAN.markdown)),
        Story.when(setRuntimeMode(t1, "approval-required")),
        Story.when(Thread.restart(t1, "Use UTC")),
        Story.turnInterrupts(t1),
        Story.turnStarts(t1, "Use UTC"),
        Story.projection(t1, ({ attempts }) =>
          assert.equal(attempts.at(-1)?.reason, "steering_restart"),
        ),
      );
    },
  );

  it.effect("fails the implementation when the access mode changes before its turn starts", () => {
    const t1 = Thread.ref("plan-context-changed");
    return story(
      ...proposedPlan(t1),
      Story.when(implement(t1), setRuntimeMode(t1, "approval-required")),
      Story.runs(t1, ["completed", "failed"]),
      Story.projection(t1, (p) =>
        assert.include(
          p.turnItems.flatMap((item) => (item.type === "error" ? [item.failure.message] : [])),
          "The implementation checkout or access mode changed before the turn started.",
        ),
      ),
    );
  });
});

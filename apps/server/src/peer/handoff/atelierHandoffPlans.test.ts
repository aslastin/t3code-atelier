import {
  NodeId,
  type OrchestrationV2PlanArtifact,
  PlanId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import { withProposedPlans } from "./atelierHandoffPlans.ts";

const threadId = ThreadId.make("thread:plans");
const planRun = RunId.make("run:plan");
const buildRun = RunId.make("run:build");

const message = (runId: RunId, role: "user" | "assistant", text: string, minute: number) => ({
  runId,
  role,
  text,
  streaming: false,
  createdAt: DateTime.makeUnsafe(`2026-12-01T10:0${minute}:00.000Z`),
});

const plan = (id: string, runId: RunId | null, markdown: string): OrchestrationV2PlanArtifact => ({
  id: PlanId.make(id),
  threadId,
  runId,
  nodeId: NodeId.make(`node:${id}`),
  status: "completed",
  kind: "proposed_plan",
  markdown,
});

it("moves a proposed plan as an assistant message after its run's messages", () => {
  const messages = [
    message(planRun, "user", "Plan the login fix.", 0),
    message(planRun, "assistant", "Reading the project first.", 1),
    message(buildRun, "user", "Implement it.", 2),
    message(buildRun, "assistant", "Done.", 3),
  ];
  const exported = withProposedPlans(messages, [
    plan("plan:codex", planRun, "## Plan\n\n1. Fix the token refresh"),
    // The steps of a todo list are not conversation text.
    {
      id: PlanId.make("plan:todo"),
      threadId,
      runId: buildRun,
      nodeId: NodeId.make("node:todo"),
      status: "completed",
      kind: "todo_list",
      steps: [],
    },
    // Its run's messages did not make the export, so neither does the plan.
    plan("plan:older", RunId.make("run:older"), "## Older plan"),
    plan("plan:runless", null, "## Runless plan"),
    // The answer already carries this plan, as OpenCode's does.
    plan("plan:carried", buildRun, "Done."),
  ]);
  expect(exported.map(({ role, text }) => [role, text])).toEqual([
    ["user", "Plan the login fix."],
    ["assistant", "Reading the project first."],
    ["assistant", "## Plan\n\n1. Fix the token refresh"],
    ["user", "Implement it."],
    ["assistant", "Done."],
  ]);
  expect(exported[2]?.createdAt).toBe(messages[1]?.createdAt);
  expect(withProposedPlans(messages, [])).toBe(messages);
});

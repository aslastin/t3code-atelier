import type {
  OrchestrationV2ConversationMessage,
  OrchestrationV2PlanArtifact,
} from "@t3tools/contracts";

/** `t3_thread_import` takes at most this many messages. */
const IMPORTED_MESSAGE_LIMIT = 2_000;

type ExportedMessage = Pick<
  OrchestrationV2ConversationMessage,
  "role" | "text" | "createdAt" | "streaming" | "notification" | "delegatedCompletion" | "runId"
>;

/**
 * A proposed plan is a card in the timeline, not a message, so a moved thread would lose its
 * text. Each plan goes as an assistant message after the last message of its run. The thread
 * there gets the text only, with no Refine or Implement.
 */
export const withProposedPlans = (
  messages: ReadonlyArray<ExportedMessage>,
  plans: ReadonlyArray<OrchestrationV2PlanArtifact>,
): ReadonlyArray<ExportedMessage> => {
  const lastOfRun = new Map(messages.map((message, index) => [message.runId, index]));
  const plansAfter = new Map<number, Array<ExportedMessage>>();
  for (const plan of plans) {
    if (plan.kind !== "proposed_plan" || plan.markdown.trim() === "") continue;
    const runId = plan.runId;
    const index = runId === null ? undefined : lastOfRun.get(runId);
    if (index === undefined) continue;
    // An answer that carries its own plan, as OpenCode's does, already moves it.
    const carried = messages.some(
      (message) =>
        message.runId === runId &&
        message.role === "assistant" &&
        message.text.includes(plan.markdown),
    );
    if (carried) continue;
    plansAfter.set(index, [
      ...(plansAfter.get(index) ?? []),
      {
        role: "assistant",
        text: plan.markdown,
        createdAt: messages[index]!.createdAt,
        streaming: false,
        runId,
      },
    ]);
  }
  if (plansAfter.size === 0) return messages;
  return messages
    .flatMap((message, index) => [message, ...(plansAfter.get(index) ?? [])])
    .slice(-IMPORTED_MESSAGE_LIMIT);
};

import type { OrchestrationV2UserInputQuestion } from "@t3tools/contracts";

export function snoozedQuestionUntil(
  question: Pick<OrchestrationV2UserInputQuestion, "forkRevision" | "forkSnoozedUntil"> | undefined,
  nowMs: number,
) {
  const until = question?.forkSnoozedUntil;
  return question?.forkRevision && until && Date.parse(until) > nowMs ? until : null;
}

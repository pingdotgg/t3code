import type {
  OrchestrationV2UserInputQuestion,
  ProviderApprovalDecision,
  ProviderApprovalOption,
  ProviderRequestKind,
  ProviderUserInputAnswers,
} from "@t3tools/contracts";

import { asRecord, nonBlank } from "./record.ts";

const cancelTurn: ProviderApprovalOption = { decision: "cancel", label: "Cancel turn" };
const approvalChoices = new Map<string, ProviderApprovalOption>([
  ["approve", { decision: "accept", label: "Allow once" }],
  ["approve_for_session", { decision: "acceptForSession", label: "Allow for this session" }],
  ["approve_permanently", { decision: "acceptAlways", label: "Always allow" }],
  ["deny", { decision: "decline", label: "Deny" }],
  ["cancel_turn", cancelTurn],
]);
const REFUSALS: ReadonlySet<ProviderApprovalDecision> = new Set(["decline", "cancel"]);

/** Vibe's approval result for a T3 decision. A decision Vibe does not know cancels the turn. */
export function vibeApprovalResult(
  decision: ProviderApprovalDecision | undefined,
  feedback?: string,
) {
  const type =
    [...approvalChoices].find(([, option]) => option.decision === decision)?.[0] ?? "cancel_turn";
  return { type: "approval" as const, decision: { type }, ...(feedback ? { feedback } : {}) };
}

export function refuseVibeCallback(params: unknown) {
  const callbackId = nonBlank(asRecord(asRecord(params)?.["callback"])?.["callbackId"]);
  return callbackId === undefined ? { accepted: false } : { callbackId, accepted: false };
}

export function vibeCallback(params: unknown) {
  const request = asRecord(params);
  const callback = asRecord(request?.["callback"]);
  const callbackId = nonBlank(callback?.["callbackId"]);
  const detail = asRecord(callback?.["detail"]);
  const kind = detail?.["kind"];
  if (!callbackId || (kind !== "approval" && kind !== "user_input")) return undefined;
  const questions: OrchestrationV2UserInputQuestion[] = [];
  if (kind === "user_input") {
    const request = asRecord(detail?.["request"]);
    if (!Array.isArray(request?.["questions"])) return undefined;
    for (const [index, value] of request["questions"].entries()) {
      const question = asRecord(value);
      const prompt = nonBlank(question?.["question"]);
      if (!prompt || !Array.isArray(question?.["options"])) return undefined;
      const options: OrchestrationV2UserInputQuestion["options"][number][] = [];
      for (const value of question["options"]) {
        const option = asRecord(value);
        const label = nonBlank(option?.["label"]);
        if (!label) return undefined;
        options.push({ label, description: nonBlank(option?.["description"]) ?? label });
      }
      questions.push({
        id: `question-${index}`,
        header: nonBlank(question?.["header"]) ?? `Question ${index + 1}`,
        question: prompt,
        options,
        multiSelect: question["multiSelect"] === true,
        allowCustomAnswer: question["hideOther"] !== true,
      });
    }
    if (questions.length === 0) return undefined;
  }
  const sessionId = nonBlank(callback?.["sessionId"]) ?? nonBlank(request?.["sessionId"]);
  const turnId = nonBlank(callback?.["turnId"]);
  const effect = asRecord(detail?.["effect"]);
  const input = asRecord(effect?.["input"]);
  const command = nonBlank(input?.["command"]);
  const filePath = nonBlank(input?.["filePath"]);
  const approvalKind: ProviderRequestKind =
    effect?.["kind"] === "shell"
      ? "command"
      : effect?.["kind"] === "file_read"
        ? "file-read"
        : effect?.["kind"] === "file_edit" || effect?.["kind"] === "file_write"
          ? "file-change"
          : "permission";
  const display = asRecord(effect?.["display"]);
  const prompt =
    command ?? filePath ?? nonBlank(display?.["message"]) ?? nonBlank(effect?.["toolName"]);
  const reason = nonBlank(detail?.["reason"]);
  const choices = detail?.["choices"];
  const offered = Array.isArray(choices)
    ? choices.flatMap((choice: unknown) => {
        const option = typeof choice === "string" ? approvalChoices.get(choice) : undefined;
        return option ? [option] : [];
      })
    : undefined;
  // Vibe accepts `cancel_turn` for any approval, so one it lists no refusal for stays declinable.
  const options =
    offered === undefined || offered.some(({ decision }) => REFUSALS.has(decision))
      ? offered
      : [...offered, cancelTurn];
  return {
    callbackId,
    ...(sessionId === undefined ? {} : { sessionId }),
    ...(turnId === undefined ? {} : { turnId }),
    kind: kind === "user_input" ? ("user_input" as const) : approvalKind,
    questions,
    ...(kind === "approval" && prompt !== undefined ? { prompt } : {}),
    ...(kind === "approval" && reason !== undefined ? { reason } : {}),
    ...(kind === "approval" && options !== undefined ? { options } : {}),
  };
}

export function vibeQuestionResult(
  questions: ReadonlyArray<OrchestrationV2UserInputQuestion>,
  answers: ProviderUserInputAnswers,
  cancelled: boolean,
) {
  return {
    type: "user_input" as const,
    result: {
      answers: cancelled
        ? []
        : questions.map((question) => {
            const value = answers[question.id];
            const answer = Array.isArray(value) ? value.join(", ") : String(value ?? "");
            return {
              question: question.question,
              answer,
              isOther:
                !question.options.some((option) => option.label === answer) &&
                !Array.isArray(value),
            };
          }),
      cancelled,
    },
  };
}

import type {
  OrchestrationV2UserInputQuestion,
  ProviderApprovalOption,
  ProviderRequestKind,
  ProviderUserInputAnswers,
} from "@t3tools/contracts";

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

const text = (value: unknown): string | undefined =>
  typeof value === "string" && value.trim() ? value : undefined;

const approvalChoices = new Map<string, ProviderApprovalOption>([
  ["approve", { decision: "accept", label: "Allow once" }],
  ["approve_for_session", { decision: "acceptForSession", label: "Allow for this session" }],
  ["approve_permanently", { decision: "acceptAlways", label: "Always allow" }],
  ["deny", { decision: "decline", label: "Deny" }],
  ["cancel_turn", { decision: "cancel", label: "Cancel turn" }],
]);

export function refuseVibeCallback(params: unknown) {
  const callbackId = text(record(record(params)?.["callback"])?.["callbackId"]);
  return callbackId === undefined ? { accepted: false } : { callbackId, accepted: false };
}

export function vibeCallback(params: unknown) {
  const request = record(params);
  const callback = record(request?.["callback"]);
  const callbackId = text(callback?.["callbackId"]);
  const detail = record(callback?.["detail"]);
  const kind = detail?.["kind"];
  if (!callbackId || (kind !== "approval" && kind !== "user_input")) return undefined;
  const questions: OrchestrationV2UserInputQuestion[] = [];
  if (kind === "user_input") {
    const request = record(detail?.["request"]);
    if (!Array.isArray(request?.["questions"])) return undefined;
    for (const [index, value] of request["questions"].entries()) {
      const question = record(value);
      const prompt = text(question?.["question"]);
      if (!prompt || !Array.isArray(question?.["options"])) return undefined;
      const options: OrchestrationV2UserInputQuestion["options"][number][] = [];
      for (const value of question["options"]) {
        const option = record(value);
        const label = text(option?.["label"]);
        if (!label) return undefined;
        options.push({ label, description: text(option?.["description"]) ?? label });
      }
      questions.push({
        id: `question-${index}`,
        header: text(question?.["header"]) ?? `Question ${index + 1}`,
        question: prompt,
        options,
        multiSelect: question["multiSelect"] === true,
        allowCustomAnswer: question["hideOther"] !== true,
      });
    }
    if (questions.length === 0) return undefined;
  }
  const sessionId = text(callback?.["sessionId"]) ?? text(request?.["sessionId"]);
  const turnId = text(callback?.["turnId"]);
  const effect = record(detail?.["effect"]);
  const input = record(effect?.["input"]);
  const command = text(input?.["command"]);
  const filePath = text(input?.["filePath"]);
  const approvalKind: ProviderRequestKind =
    effect?.["kind"] === "shell"
      ? "command"
      : effect?.["kind"] === "file_read"
        ? "file-read"
        : effect?.["kind"] === "file_edit" || effect?.["kind"] === "file_write"
          ? "file-change"
          : "permission";
  const display = record(effect?.["display"]);
  const prompt = command ?? filePath ?? text(display?.["message"]) ?? text(effect?.["toolName"]);
  const reason = text(detail?.["reason"]);
  const choices = detail?.["choices"];
  const options = Array.isArray(choices)
    ? choices.flatMap((choice: unknown) => {
        const option = typeof choice === "string" ? approvalChoices.get(choice) : undefined;
        return option ? [option] : [];
      })
    : undefined;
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

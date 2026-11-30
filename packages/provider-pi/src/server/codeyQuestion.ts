import type { OrchestrationV2UserInputQuestion } from "@t3tools/contracts";

export const CODEY_NATIVE_QUESTION_ENV = "CODEY_NATIVE_QUESTION_UI";
export const CODEY_QUESTION_PREFIX = "codey.ask_user.v1:";

export const CODEY_SHORT_ANSWER_LIMIT = 240;

const idPattern = /^[a-z][a-z0-9_-]{0,23}$/;
const controls = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const plain = (value: unknown, max: number): value is string =>
  typeof value === "string" &&
  value.length <= max &&
  value.trim().length > 0 &&
  !controls.test(value);

function record(value: unknown): Record<string, unknown> | undefined {
  if (typeof value === "object" && value !== null && !Array.isArray(value)) {
    return value as Record<string, unknown>;
  }
}

export function codeyQuestion(
  nativeRequestId: string,
  title: string,
  wireOptions: unknown,
): OrchestrationV2UserInputQuestion | undefined {
  if (!title.startsWith(CODEY_QUESTION_PREFIX) || title.length > 2_000) return;
  let data: Record<string, unknown> | undefined;
  try {
    data = record(JSON.parse(title.slice(CODEY_QUESTION_PREFIX.length)));
  } catch {
    return;
  }
  if (
    !data ||
    Object.keys(data).length !== 3 ||
    typeof data.id !== "string" ||
    !idPattern.test(data.id) ||
    !plain(data.question, 160) ||
    !Array.isArray(data.options) ||
    !Array.isArray(wireOptions) ||
    wireOptions.length !== data.options.length ||
    data.options.length < 2 ||
    data.options.length > 4
  ) {
    return;
  }
  const options: Array<OrchestrationV2UserInputQuestion["options"][number]> = [];
  const ids = new Set<string>();
  const titles = new Set<string>();
  let recommended = false;
  for (const [index, entry] of data.options.entries()) {
    const option = record(entry);
    if (
      !option ||
      Object.keys(option).length !== 4 ||
      typeof option.id !== "string" ||
      !idPattern.test(option.id) ||
      ids.has(option.id) ||
      wireOptions[index] !== option.id ||
      !plain(option.title, 40) ||
      !plain(option.description, 100) ||
      typeof option.recommended !== "boolean" ||
      (recommended && option.recommended)
    ) {
      return;
    }
    const normalized = option.title.trim().normalize("NFKC").toLowerCase();
    if (titles.has(normalized)) return;
    ids.add(option.id);
    titles.add(normalized);
    recommended ||= option.recommended;
    options.push({
      label: option.title.trim(),
      description: option.recommended
        ? `Recommended · ${option.description.trim()}`
        : option.description.trim(),
      // Both clients submit selected values verbatim and trim custom text.
      value: `\t${option.id}`,
    });
  }
  return {
    id: nativeRequestId,
    header: "Question from Codey",
    question: data.question.trim(),
    options,
    allowCustomAnswer: true,
  };
}

export function codeyQuestionAnswer(
  question: OrchestrationV2UserInputQuestion,
  answer: unknown,
): string | undefined {
  if (typeof answer !== "string") return;
  const option = question.options.find((choice) => choice.value === answer);
  if (option) return JSON.stringify({ optionId: answer.slice(1) });
  if (plain(answer, CODEY_SHORT_ANSWER_LIMIT)) return JSON.stringify({ custom: answer.trim() });
}

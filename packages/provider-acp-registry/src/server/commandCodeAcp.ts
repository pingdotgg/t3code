import { TrimmedNonEmptyString } from "@t3tools/contracts";
import type { AcpAdapterV2Flavor } from "@t3tools/provider-acp/server/adapter";
import * as Schema from "effect/Schema";
import type { AcpRegistrySettings } from "../settings.ts";

// These match the detection in mcpTransport.ts.
const COMMAND_CODE_EXECUTABLES = /^(?:cmdc|command-code|commandcode)(?:\.exe)?$/iu;
const COMMAND_CODE_ENTRY_POINTS = [
  /(?:^|[\\/])node_modules[\\/]command-code[\\/]/iu,
  /(?:^|[\\/])command-code[\\/]dist[\\/](?:index|cli)\.mjs$/iu,
];

export const isCommandCode = (settings: AcpRegistrySettings) => {
  if (settings.source !== "local") {
    return false;
  }
  const executable = settings.commandPath.split(/[\\/]/u).pop() ?? "";
  return (
    COMMAND_CODE_EXECUTABLES.test(executable) ||
    settings.commandArgs.some((argument) =>
      COMMAND_CODE_ENTRY_POINTS.some((pattern) => pattern.test(argument)),
    )
  );
};

const isQuestionInput = Schema.is(
  Schema.Struct({
    question: TrimmedNonEmptyString,
    options: Schema.Array(TrimmedNonEmptyString).check(Schema.isMinLength(1)),
  }),
);

// Command Code asks its question tool through session/request_permission: the tool call's
// rawInput holds the question and answer labels, and each answer is an allow_once option
// `option_<index>` named "label" or "label: description". The picked optionId is the answer.
export const extractCommandCodePermissionQuestion: NonNullable<
  AcpAdapterV2Flavor["extractPermissionQuestion"]
> = (request) => {
  const { toolCall } = request;
  const input = toolCall.rawInput;
  if (toolCall.kind !== "other" || !isQuestionInput(input)) return undefined;
  if (input.options.length !== request.options.length) return undefined;
  const options: Array<{ value: string; label: string; description: string }> = [];
  for (const [index, option] of request.options.entries()) {
    const label = input.options[index]!.trim();
    if (option.kind !== "allow_once" || option.optionId !== `option_${index}`) return undefined;
    const name = option.name.trim();
    const description = name.startsWith(`${label}: `) ? name.slice(label.length + 2).trim() : "";
    options.push({ value: option.optionId, label, description: description || label });
  }
  const question = input.question.trim();
  const title = toolCall.title?.trim() ?? "";
  const header = title.endsWith(`: ${question}`) ? title.slice(0, -question.length - 2).trim() : "";
  const id = toolCall.toolCallId;
  return {
    question: {
      id,
      header: header || "Question",
      question,
      multiSelect: false,
      allowCustomAnswer: false,
      options,
    },
    respond: (answers) => {
      const answer = answers[id];
      const value = Array.isArray(answer) && answer.length === 1 ? answer[0] : answer;
      const picked =
        options.find((option) => option.value === value) ??
        options.find((option) => option.label === value);
      return picked === undefined
        ? undefined
        : { outcome: { outcome: "selected", optionId: picked.value } };
    },
  };
};

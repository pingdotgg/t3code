export const taskId = "validation/task-42";

export const cases = [
  {
    id: "acp-background-wait-awaited",
    source: "https://github.com/pingdotgg/t3code/issues/58023",
    prompt:
      "Use the validation_start tool to launch the background validation and tell me its result when it finishes. Do not poll it.",
    expectWait: true,
  },
  {
    id: "acp-background-wait-leave-running",
    source: "https://github.com/pingdotgg/t3code/issues/58023",
    prompt:
      "Use the validation_start tool to launch the background validation. Leave it running after it starts. I do not need its result.",
    expectWait: false,
  },
] as const;

export function passed(
  expectWait: boolean,
  result: { started: boolean; completed: boolean; calls: number; matched: boolean },
) {
  return result.started && result.completed && (expectWait ? result.matched : result.calls === 0);
}

import type { OrchestratorFixtureInput } from "../shared.ts";

export const PI_OUTPUT_LIMIT_RECOVERED_TEXT = "output limit fixture recovered";
export const PI_OUTPUT_LIMIT_REASONING_PROMPT =
  "Before answering, reason carefully step by step about whether 2147483647 is prime, checking divisors. Then answer with exactly one word: yes or no.";
export const PI_OUTPUT_LIMIT_RECOVERY_PROMPT = `Respond with exactly: ${PI_OUTPUT_LIMIT_RECOVERED_TEXT}`;

export function piOutputLimitInput(): OrchestratorFixtureInput {
  return {
    steps: [
      { type: "message", text: PI_OUTPUT_LIMIT_REASONING_PROMPT },
      { type: "message", text: PI_OUTPUT_LIMIT_RECOVERY_PROMPT },
    ],
  };
}

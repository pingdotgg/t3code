import type { OrchestratorFixtureInput } from "../shared.ts";

export const NATIVE_SLEEP_PROMPT =
  "Call the native clock.sleep tool once for 1000 ms, then reply awake. Do not use the shell or any other tool.";

export function nativeSleepInput(): OrchestratorFixtureInput {
  return { steps: [{ type: "message", text: NATIVE_SLEEP_PROMPT }] };
}

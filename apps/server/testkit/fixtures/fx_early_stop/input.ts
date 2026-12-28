import { SIMPLE_PROMPT, TURN_INTERRUPT_PROMPT, type OrchestratorFixtureInput } from "../shared.ts";

/**
 * Stop right after the prompt, then a follow-up. Stop closes the fx session and
 * the follow-up reloads it in a new process. Turns are live fx 0.0.13 frames; the
 * close/reload frames are spliced from this recording's session/close and session/new.
 */
export function fxEarlyStopInput(): OrchestratorFixtureInput {
  return {
    steps: [
      { type: "message", text: TURN_INTERRUPT_PROMPT },
      { type: "interrupt", targetRunIndex: 1 },
      { type: "message", text: SIMPLE_PROMPT },
    ],
  };
}

import {
  MULTI_TURN_FIRST_PROMPT,
  MULTI_TURN_SECOND_PROMPT,
  type OrchestratorFixtureInput,
} from "../shared.ts";

/** Each run has stopped ingesting before Pi sends the extension output that follows it. */
export function piLateExtensionOutputInput(): OrchestratorFixtureInput {
  return {
    steps: [
      { type: "message", text: MULTI_TURN_FIRST_PROMPT },
      { type: "await_run_status", targetRunIndex: 1, status: "completed" },
      { type: "release_replay_gate", label: "late_notify" },
      {
        type: "await_run_status",
        targetRunIndex: 1,
        status: "completed",
        waitForTurnItemType: "system_notice",
      },
      { type: "message", text: MULTI_TURN_SECOND_PROMPT },
      { type: "await_run_status", targetRunIndex: 2, status: "completed" },
      { type: "release_replay_gate", label: "late_custom_message" },
      {
        type: "await_run_status",
        targetRunIndex: 2,
        status: "completed",
        waitForTurnItemType: "system_notice",
      },
    ],
  };
}

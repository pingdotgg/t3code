import type { OrchestratorFixtureInput } from "../shared.ts";

export function codexComputerUseInput(): OrchestratorFixtureInput {
  return {
    runtimeMode: "full-access",
    steps: [
      { type: "message", text: "Test seven clicks in ConsentProbe only." },
      { type: "approve_next_runtime_request", decision: "acceptForSession" },
    ],
  };
}

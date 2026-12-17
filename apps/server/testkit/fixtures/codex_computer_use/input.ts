import type { OrchestratorFixtureInput } from "../shared.ts";

export function codexComputerUseInput(): OrchestratorFixtureInput {
  return {
    runtimeMode: "full-access",
    steps: [{ type: "message", text: "Test seven clicks in ConsentProbe only." }],
  };
}

import type { OrchestratorFixtureInput } from "../shared.ts";

export const BOB_FULL_ACCESS_WRITE_FILE = "bob-full-access-probe.txt";
export const BOB_FULL_ACCESS_WRITE_CONTENT = "bob full access probe";
export const BOB_FULL_ACCESS_WRITE_PROMPT = [
  `Create a file named ${BOB_FULL_ACCESS_WRITE_FILE} in the current workspace containing exactly: ${BOB_FULL_ACCESS_WRITE_CONTENT}`,
  "Use one file write tool call and nothing else, then reply exactly: bob full access done",
].join("\n");

/** Full access launches `bob acp --auto-approve`, so Bob writes without asking anyone. */
export function bobFullAccessWriteInput(): OrchestratorFixtureInput {
  return {
    runtimeMode: "full-access",
    steps: [{ type: "message", text: BOB_FULL_ACCESS_WRITE_PROMPT }],
  };
}

import type { OrchestratorFixtureInput } from "../shared.ts";

export const FX_COMPACTION_MARKER = "compaction-marker-FX9Q";

export function fxCompactionInput(): OrchestratorFixtureInput {
  return {
    // Replay remaps Full access to Supervised, matching the other fx fixtures.
    runtimeMode: "approval-required",
    steps: [
      {
        type: "message",
        text: `Remember the opaque marker ${FX_COMPACTION_MARKER} for later. Respond with exactly: compaction marker stored`,
      },
      { type: "message", text: "Reply with exactly: turn-1-ok" },
      { type: "message", text: "Reply with exactly: turn-2-ok" },
      { type: "message", text: "Reply with exactly: turn-3-ok" },
      { type: "message", text: "/compact" },
      {
        type: "message",
        text: "Return the opaque marker I asked you to remember. Respond with only the marker.",
      },
    ],
  };
}

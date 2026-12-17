export type MascotMood = "idle" | "working" | "done" | "error";

import type { OrchestrationV2RunStatus } from "@t3tools/contracts";

export function mascotMood(
  status: OrchestrationV2RunStatus | "idle" | null | undefined,
): MascotMood {
  switch (status) {
    case "preparing":
    case "queued":
    case "starting":
    case "running":
      return "working";
    case "completed":
      return "done";
    case "failed":
      return "error";
    default:
      return "idle";
  }
}

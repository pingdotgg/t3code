import type { OrchestratorMcpThreadSendResult } from "@t3tools/contracts";
import { Flag } from "effect/cli";

export const threadSendForkFlags = {
  idleOnly: Flag.Boolean("idle-only").pipe(
    Flag.withDescription(
      "Start a turn only when the thread is idle; skip otherwise without queueing.",
    ),
    Flag.withDefault(false),
  ),
  silent: Flag.Boolean("silent").pipe(
    Flag.withDescription(
      "Dispatch as a silent system trigger hidden from Chat and Classic timelines.",
    ),
    Flag.withDefault(false),
  ),
};

export function threadSendForkArgs(flags: {
  readonly idleOnly: boolean;
  readonly silent: boolean;
}): {
  readonly idleOnly?: true;
  readonly silent?: true;
} {
  return {
    ...(flags.idleOnly ? { idleOnly: true as const } : {}),
    ...(flags.silent ? { silent: true as const } : {}),
  };
}

export function threadSendDeliveryText(
  delivery: OrchestratorMcpThreadSendResult["delivery"],
): string {
  if (delivery === "skipped") return "Skipped.";
  if (delivery === "queued") return "Queued.";
  return "Sent.";
}

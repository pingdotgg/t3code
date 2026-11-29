import * as Context from "effect/Context";
import type { AgentSessionImporterService } from "./AgentSessionImporter.ts";
import type { OrchestrationV2AppThread } from "@t3tools/contracts";

export class AgentSessionImporter extends Context.Service<
  AgentSessionImporter,
  AgentSessionImporterService
>()(
  // @effect-diagnostics-next-line deterministicKeys:off -- keep the public tag stable across the lazy split.
  "t3/project/AgentSessionImporter",
) {}

export function isNativeHistoryPending(input: {
  readonly historyOrigin: OrchestrationV2AppThread["historyOrigin"];
  readonly hasRun: boolean;
}): boolean {
  return input.historyOrigin !== "v1_import" && !input.hasRun;
}

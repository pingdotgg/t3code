import type { OrchestrationV2WorkflowAgent } from "@t3tools/contracts/orchestrationV2";

import { field, text } from "./unknownField.ts";

export type WorkflowAgentMetadata = Pick<OrchestrationV2WorkflowAgent, "effort" | "speed"> & {
  readonly messageId?: string;
  readonly model?: string;
};

export function mergeWorkflowAgentMetadata(
  lines: ReadonlyArray<unknown>,
  previous: WorkflowAgentMetadata = {},
): WorkflowAgentMetadata {
  let metadata = previous;
  for (const entry of lines) {
    if (
      field(entry, "type") !== "assistant" ||
      field(entry, "isMeta") === true ||
      field(entry, "isApiErrorMessage") === true
    )
      continue;
    const message = field(entry, "message");
    const model = text(field(message, "model"));
    if (model === "<synthetic>") continue;
    const messageId = text(field(message, "id"));
    const effort = text(field(entry, "effort"));
    const speed = text(field(field(message, "usage"), "speed"));
    metadata = {
      ...(messageId !== undefined && messageId === metadata.messageId ? metadata : {}),
      ...(messageId === undefined ? {} : { messageId }),
      ...(model === undefined ? {} : { model }),
      ...(effort === undefined ? {} : { effort }),
      ...(speed === undefined ? {} : { speed }),
    };
  }
  return metadata;
}

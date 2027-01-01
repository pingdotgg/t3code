import {
  recordedToolDiff,
  type ToolCallDiffItem,
} from "@t3tools/client-runtime/work-log/tool-call-diff";
import { mSource, msg } from "gt-react";
import type { MessageResolver } from "../i18n/messages";

export function toolCallDiff(
  item: ToolCallDiffItem,
  workspaceRoot?: string,
  resolve: MessageResolver = mSource,
) {
  const { patch, before, after, truncated } = recordedToolDiff(item, workspaceRoot);
  return {
    patch,
    content: patch?.trim()
      ? []
      : [
          { label: resolve(msg("Recorded content before")), text: before },
          { label: resolve(msg("Recorded content after")), text: after },
        ].filter((entry): entry is { label: string; text: string } => entry.text !== undefined),
    truncated,
  };
}

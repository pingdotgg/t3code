import type { RunId } from "@t3tools/contracts/baseSchemas";
import {
  spokenStepLabel,
  spokenTurnDetail,
  type SpokenEntry,
  type TurnDetail,
} from "@t3tools/client-runtime/state/turn-detail-announcement";
import * as DateTime from "effect/DateTime";
import { type M, mSource, msg } from "gt-react";

import type { TimelineEntry, WorkLogEntry } from "../../session-logic";
import {
  liveWorkEntryLabel,
  timelineEntryRunId,
  timelineEntryStartsResponse,
} from "./MessagesTimeline.logic";

type MessageEntry = Extract<TimelineEntry, { kind: "message" }>;

// A steer starts a new attempt in the same run. The reply it cut off also stops streaming,
// so only one that completed before the steer finished; see completeSupersededReplyEntryIds.
function completedBeforeSuperseded(entry: MessageEntry) {
  const item = entry.projectedItem?.item;
  const supersededAt = entry.attempt?.completedAt ?? null;
  return (
    item?.type === "assistant_message" &&
    item.status === "completed" &&
    item.completedAt !== null &&
    supersededAt !== null &&
    DateTime.isLessThan(item.completedAt, supersededAt)
  );
}

function stepLabel(
  work: WorkLogEntry,
  workspaceRoot: string | undefined,
  windowsHost: boolean,
  m: M,
): string | null {
  // Reasoning text is never read out.
  if (work.itemType === "reasoning") return m(msg("Thinking"));
  const status = work.toolLifecycleStatus;
  if (status === "failed" || status === "declined" || status === "stopped") return null;
  const label = liveWorkEntryLabel(work, workspaceRoot, true, m, windowsHost)
    .replace(/\s+/g, " ")
    .trim();
  return label === "" ? null : spokenStepLabel(work, label, m);
}

/**
 * It reads the thread's entries before "Tool calls in chat" hides any, so what is spoken follows
 * the announcement setting alone.
 */
export function turnDetail(
  entries: ReadonlyArray<TimelineEntry>,
  workspaceRoot: string | undefined,
  knownTailId: string | null,
  windowsHost = false,
  m: M = mSource,
): TurnDetail {
  const read = (entry: TimelineEntry): SpokenEntry => {
    const runId: RunId | null = timelineEntryRunId(entry);
    const base = { id: entry.id, runId, attemptId: entry.attempt?.id ?? null };
    if (timelineEntryStartsResponse(entry)) return { ...base, kind: "start" };
    if (entry.kind === "event") return { ...base, kind: "aside" };
    if (entry.kind === "work") {
      const work = entry.entry;
      if (work.sourceActivityKind === "context-compaction") {
        return {
          ...base,
          kind: "compaction",
          label: work.toolLifecycleStatus === "inProgress" ? work.label : null,
        };
      }
      // Notices, todo lists and checkpoints sit beside the turn's steps without being one.
      if (work.tone !== "tool" && work.itemType !== "reasoning") return { ...base, kind: "aside" };
      return {
        ...base,
        kind: "step",
        label: () =>
          work.itemType === "approval_request" || work.itemType === "user_input_request"
            ? undefined
            : stepLabel(work, workspaceRoot, windowsHost, m),
      };
    }
    if (entry.kind !== "message") return { ...base, kind: "output" };
    if (entry.message.role !== "assistant") return { ...base, kind: "aside" };
    return {
      ...base,
      kind: "message",
      messageId: entry.message.id,
      text: entry.message.text,
      streaming: entry.message.streaming,
      attemptSuperseded: entry.attempt?.status === "superseded",
      completedBeforeSuperseded: () => completedBeforeSuperseded(entry),
    };
  };
  return spokenTurnDetail(entries, read, knownTailId);
}

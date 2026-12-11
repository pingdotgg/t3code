import { useLayoutEffect, useRef } from "react";
import type { RunId } from "@t3tools/contracts";
import type { ToolCallVisibility } from "@t3tools/contracts/settings";
import type { TimelineEntry } from "../../session-logic";
import {
  timelineTurnFoldRunIdsByEntryId,
  type MessagesTimelineRow,
  type TimelineLatestRun,
} from "./MessagesTimeline.logic";
import type { ThreadFindPositionReader } from "./threadFind";
import { attachThreadFindTimeline } from "./threadFindStore";
import { readThreadFindPosition } from "./threadFindPosition";

/** Hands thread find how to read the find position of this timeline's viewport. */
export function useThreadFindPositionReader({
  threadKey,
  navigate,
  timelineViewportElement,
  findFoldRunIds,
  timelineEntries,
  latestRun,
  runningRunId,
  isWorking,
  runlessWorkActive,
  toolCallVisibility,
  rows,
  contentInsetEndAdjustment,
}: {
  readonly threadKey: string;
  readonly navigate: () => void;
  readonly timelineViewportElement: HTMLDivElement | null;
  readonly findFoldRunIds: ReadonlyMap<string, RunId> | null;
  readonly timelineEntries: ReadonlyArray<TimelineEntry>;
  readonly latestRun: TimelineLatestRun | null;
  readonly runningRunId: RunId | null;
  readonly isWorking: boolean;
  readonly runlessWorkActive: boolean;
  readonly toolCallVisibility: ToolCallVisibility;
  readonly rows: MessagesTimelineRow[];
  readonly contentInsetEndAdjustment: number;
}) {
  const latestRef = useRef({
    findFoldRunIds,
    timelineEntries,
    latestRun,
    runningRunId,
    isWorking,
    runlessWorkActive,
    toolCallVisibility,
    rows,
    contentInsetEndAdjustment,
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- publishes the latest timeline data to a ref read lazily when find opens
  useLayoutEffect(() => {
    latestRef.current = {
      findFoldRunIds,
      timelineEntries,
      latestRun,
      runningRunId,
      isWorking,
      runlessWorkActive,
      toolCallVisibility,
      rows,
      contentInsetEndAdjustment,
    };
  });

  // Layout effect so a find opened right after a thread switch reads this viewport.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- attaches the timeline viewport's position reader to the thread find registry
  useLayoutEffect(() => {
    if (!timelineViewportElement) return;
    const read: ThreadFindPositionReader = (query) => {
      const current = latestRef.current;
      const foldRunIds =
        current.findFoldRunIds ??
        timelineTurnFoldRunIdsByEntryId({
          timelineEntries: current.timelineEntries,
          latestRun: current.latestRun,
          runningRunId: current.runningRunId,
          isWorking: current.isWorking,
          runlessWorkActive: current.runlessWorkActive,
          toolCallVisibility: current.toolCallVisibility,
        });
      const entryById = new Map(current.timelineEntries.map((entry) => [entry.id, entry]));
      return readThreadFindPosition(
        timelineViewportElement,
        query,
        (rowId) => {
          const rowIndex = current.rows.findIndex((row) => row.id === rowId);
          // Folds keep some plans and replies visible below them, so the earliest entry wins.
          const earlier = (a: TimelineEntry | undefined, b: TimelineEntry) =>
            a && current.timelineEntries.indexOf(a) < current.timelineEntries.indexOf(b) ? a : b;
          let folded: TimelineEntry | undefined;
          for (const row of current.rows.slice(Math.max(0, rowIndex))) {
            if (row.kind !== "turn-fold" && row.kind !== "attempt-fold") {
              const entry = entryById.get(row.id);
              if (entry && (entry.kind === "message" || entry.kind === "proposed-plan"))
                return earlier(folded, entry).id;
              continue;
            }
            const entry = current.timelineEntries.find((entry) => {
              const runId =
                row.kind === "turn-fold"
                  ? foldRunIds.get(entry.id)
                  : entry.kind === "message"
                    ? entry.message.runId
                    : entry.kind === "proposed-plan"
                      ? entry.proposedPlan.runId
                      : null;
              return (
                runId === row.runId &&
                (entry.kind === "proposed-plan" ||
                  (entry.kind === "message" && entry.message.role === "assistant")) &&
                (row.kind !== "attempt-fold" || entry.attempt?.id === row.attemptId)
              );
            });
            if (entry) folded = earlier(folded, entry);
          }
          return folded?.id;
        },
        current.contentInsetEndAdjustment,
      );
    };
    return attachThreadFindTimeline({ threadKey, readPosition: read, navigate });
  }, [navigate, threadKey, timelineViewportElement]);
}

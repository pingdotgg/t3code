import type { OrchestrationV2ThreadProjection } from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";

type ProjectedItem = OrchestrationV2ThreadProjection["visibleTurnItems"][number];
export type TurnItem = ProjectedItem["item"];
type Run = Pick<
  OrchestrationV2ThreadProjection["runs"][number],
  "id" | "status" | "requestedAt" | "startedAt" | "completedAt"
>;

export type FeedRow =
  | { readonly type: "user"; readonly key: string; readonly text: string; readonly time: string }
  | {
      readonly type: "assistant";
      readonly key: string;
      readonly itemId: string;
      readonly streaming: boolean;
    }
  | {
      readonly type: "work";
      readonly key: string;
      readonly runId: string;
      readonly label: string;
      readonly expanded: boolean;
      readonly working: boolean;
    }
  | {
      readonly type: "activity";
      readonly key: string;
      readonly label: string;
      readonly icon: string;
      readonly failed: boolean;
    };

// Bookkeeping rows the RN feed never shows either.
const HIDDEN = new Set<string>(["thread_created", "checkpoint"]);
const ACTIVE_RUN = new Set<string>(["queued", "preparing", "starting", "running", "waiting"]);

export function formatDuration(ms: number): string {
  if (ms < 60_000) return `${(Math.max(ms, 0) / 1000).toFixed(1)}s`;
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 60) return `${minutes}m ${Math.floor((ms % 60_000) / 1000)}s`;
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`;
}

export function formatClock(time: DateTime.Utc): string {
  const date = new Date(DateTime.toEpochMillis(time));
  const hours = date.getHours();
  const minutes = String(date.getMinutes()).padStart(2, "0");
  return `${hours % 12 === 0 ? 12 : hours % 12}:${minutes} ${hours < 12 ? "AM" : "PM"}`;
}

function activity(item: TurnItem): { readonly label: string; readonly icon: string } {
  switch (item.type) {
    case "command_execution":
      return { label: item.input.split("\n")[0] ?? item.input, icon: "apple.terminal" };
    case "file_change":
      return { label: item.title ?? "Edited files", icon: "pencil" };
    case "file_search":
      return { label: item.title ?? "Searched files", icon: "magnifyingglass" };
    case "web_search":
      return { label: item.title ?? "Searched the web", icon: "globe" };
    case "reasoning":
      return { label: "Thought", icon: "brain" };
    case "todo_list":
      return { label: item.title ?? "Updated the plan", icon: "checklist" };
    case "assistant_message":
      return { label: item.text.split("\n")[0] ?? "", icon: "text.bubble" };
    case "error":
      return { label: item.title ?? "Error", icon: "exclamationmark.circle" };
    default:
      return {
        label: item.title ?? item.type.replaceAll("_", " "),
        icon: "wrench.and.screwdriver",
      };
  }
}

/**
 * The RN feed's shape: each run shows its user message, one collapsible "Worked for" row over
 * its tool activity and commentary, then its final answer.
 */
export function buildFeedRows(
  projection: {
    readonly visibleTurnItems: ReadonlyArray<ProjectedItem>;
    readonly runs: ReadonlyArray<Run>;
  },
  expandedRunIds: ReadonlySet<string>,
  nowMs: number,
): ReadonlyArray<FeedRow> {
  const runs = new Map<string, Run>(projection.runs.map((run) => [run.id, run]));
  const segments: Array<{ readonly runId: string | null; readonly items: Array<TurnItem> }> = [];
  for (const { item } of projection.visibleTurnItems) {
    if (HIDDEN.has(item.type)) continue;
    const last = segments.at(-1);
    if (item.runId !== null && last?.runId === item.runId) last.items.push(item);
    else segments.push({ runId: item.runId, items: [item] });
  }

  const rows: Array<FeedRow> = [];
  for (const segment of segments) {
    const run = segment.runId === null ? undefined : runs.get(segment.runId);
    const working = run !== undefined && ACTIVE_RUN.has(run.status);
    const answerIndex = segment.items.findLastIndex((item) => item.type === "assistant_message");
    const work: Array<TurnItem> = [];
    segment.items.forEach((item, index) => {
      if (item.type === "user_message") {
        rows.push({
          type: "user",
          key: item.id,
          text: item.text,
          time: formatClock(item.startedAt ?? item.updatedAt),
        });
      } else if (index !== answerIndex || segment.runId === null) {
        work.push(item);
      }
    });

    if (segment.runId === null) {
      for (const item of work) {
        rows.push({
          type: "activity",
          key: item.id,
          failed: item.type === "error",
          ...activity(item),
        });
      }
      continue;
    }
    if (work.length > 0 || working) {
      const startedAt = run?.startedAt ?? run?.requestedAt;
      const endMs = run?.completedAt ? DateTime.toEpochMillis(run.completedAt) : nowMs;
      const elapsed = startedAt === undefined ? 0 : endMs - DateTime.toEpochMillis(startedAt);
      const expanded = expandedRunIds.has(segment.runId);
      rows.push({
        type: "work",
        key: `work:${segment.runId}`,
        runId: segment.runId,
        label: working
          ? `Working for ${formatDuration(elapsed)}`
          : `Worked for ${formatDuration(elapsed)}`,
        expanded,
        working,
      });
      if (expanded) {
        for (const item of work) {
          rows.push({
            type: "activity",
            key: item.id,
            failed: item.type === "error",
            ...activity(item),
          });
        }
      }
    }
    const answer = segment.items[answerIndex];
    if (answer !== undefined)
      rows.push({ type: "assistant", key: answer.id, itemId: answer.id, streaming: working });
  }
  return rows;
}

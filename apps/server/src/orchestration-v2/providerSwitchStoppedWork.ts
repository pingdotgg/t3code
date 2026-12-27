import type {
  OrchestrationV2ProviderThread,
  OrchestrationV2RestartCancelledBackgroundWork,
  OrchestrationV2Run,
  OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import { pendingBackgroundTurnItems } from "@t3tools/shared/orchestrationV2PendingBackgroundWork";
import * as DateTime from "effect/DateTime";

import { cancelledRosterTaskWork, cancelledTurnItemWork } from "./RestartBackgroundNote.ts";

type Work = OrchestrationV2RestartCancelledBackgroundWork;

export {
  BACKGROUND_WORK_BLOCKS_SWITCH_CODE,
  isBackgroundWorkStopCode,
} from "@t3tools/shared/orchestrationV2ThreadError";

/** Turn items that can be background work, and the statuses they have while it runs. */
export const BACKGROUND_WORK_ITEM_TYPES: ReadonlyArray<OrchestrationV2TurnItem["type"]> = [
  "command_execution",
  "dynamic_tool",
  "subagent",
];
export const ACTIVE_WORK_ITEM_STATUSES: ReadonlyArray<OrchestrationV2TurnItem["status"]> = [
  "pending",
  "running",
  "waiting",
];

const MAX_TAIL_CHARS = 500;
const MAX_NOTE_ENTRIES = 10;

function outputTail(item: OrchestrationV2TurnItem | undefined): string | undefined {
  if (item?.type !== "command_execution" || item.output === undefined) return undefined;
  const text = item.output.trimEnd();
  if (text === "") return undefined;
  return text.length <= MAX_TAIL_CHARS ? text : `…${text.slice(-MAX_TAIL_CHARS)}`;
}

/**
 * What a provider switch is about to stop on these provider threads: their background roster,
 * plus running background items the roster does not list. Each entry says how long it ran and
 * the end of its output when the projection has them.
 */
export function stoppedBackgroundWork(input: {
  readonly providerThreads: ReadonlyArray<OrchestrationV2ProviderThread>;
  readonly runs: ReadonlyArray<OrchestrationV2Run>;
  readonly turnItems: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly now: DateTime.Utc;
}): ReadonlyArray<Work> {
  const nowMs = DateTime.toEpochMillis(input.now);
  const providerThreadIds = new Set(input.providerThreads.map((thread) => thread.id));
  const items = pendingBackgroundTurnItems({
    turnItems: input.turnItems.filter(
      (item) => item.providerThreadId != null && providerThreadIds.has(item.providerThreadId),
    ),
    runs: input.runs,
  });
  const itemsById = new Map(items.map((item) => [String(item.id), item]));
  const ranFor = (startedAt: DateTime.Utc | null | undefined) =>
    startedAt == null ? undefined : Math.max(0, nowMs - DateTime.toEpochMillis(startedAt));
  const withDetail = (
    work: Work,
    item: OrchestrationV2TurnItem | undefined,
    startedAt?: DateTime.Utc | null,
  ) => {
    const ranForMs = ranFor(item?.startedAt ?? startedAt);
    const tail = outputTail(item);
    return {
      ...work,
      ...(ranForMs === undefined ? {} : { ranForMs }),
      ...(tail === undefined ? {} : { outputTail: tail }),
    };
  };
  const listed = new Set<string>();
  const work: Array<Work> = [];
  for (const thread of input.providerThreads) {
    for (const task of thread.pendingBackgroundTasks ?? []) {
      const item = task.itemId === undefined ? undefined : itemsById.get(String(task.itemId));
      if (item !== undefined) listed.add(String(item.id));
      const run = input.runs.find((candidate) => candidate.id === task.runId);
      work.push(withDetail(cancelledRosterTaskWork(task), item, run?.startedAt));
    }
  }
  for (const item of items) {
    if (listed.has(String(item.id))) continue;
    const entry = cancelledTurnItemWork(item);
    if (entry !== undefined) work.push(withDetail(entry, item));
  }
  return work;
}

function formatDuration(ms: number): string {
  const minutes = Math.floor(ms / 60_000);
  if (minutes < 1) return "under a minute";
  if (minutes < 60) return `${minutes} min`;
  const hours = Math.floor(minutes / 60);
  return `${hours} h ${minutes % 60} min`;
}

/** Told to the turn after a switch, so the new provider can rerun what it still needs. */
export function providerSwitchStoppedWorkNote(work: ReadonlyArray<Work>): string {
  const omitted = work.length - MAX_NOTE_ENTRIES;
  return [
    "Note: switching the model or provider for this turn stopped this background work before it finished. It will not report back, so rerun what you still need and wait for its result:",
    ...work
      .slice(0, MAX_NOTE_ENTRIES)
      .flatMap((entry) => [
        `- ${entry.kind}: ${entry.label}${entry.ranForMs === undefined ? "" : ` (ran ${formatDuration(entry.ranForMs)})`}`,
        ...(entry.outputTail === undefined
          ? []
          : [`  Last output:\n${entry.outputTail.replaceAll(/^/gm, "    ")}`]),
      ]),
    ...(omitted > 0 ? [`- and ${omitted} more`] : []),
  ].join("\n");
}

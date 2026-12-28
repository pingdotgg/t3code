import * as DateTime from "effect/DateTime";
import type { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import type { ThreadPullRequestLink } from "@t3tools/contracts/threadPullRequest";
import { resolveT3McpSummaryAction } from "@t3tools/shared/t3McpToolPresentation";

import { sourceControlClients } from "../sourceControlClients.ts";
import { arrayElementsEqual } from "../state/entities.ts";
import { startedPullRequestWatch } from "../t3ToolSummary.ts";
import { threadPullRequestKeyOf } from "../threadPullRequests.ts";

type Row = OrchestrationV2ProjectedTurnItem;
type StartedWatch = NonNullable<ReturnType<typeof startedPullRequestWatch>>;

const startedWatches = new WeakMap<Row, StartedWatch | null>();
const endedRows = new WeakMap<Row, Row>();
const presented = new WeakMap<
  ReadonlyArray<Row>,
  {
    readonly links: ReadonlyArray<ThreadPullRequestLink>;
    readonly threadId: ThreadId;
    readonly rows: ReadonlyArray<Row>;
  }
>();

function startedWatchOf(row: Row, threadId: ThreadId): StartedWatch | null {
  const { item } = row;
  if (item.type !== "dynamic_tool" || item.status !== "completed") return null;
  let watch = startedWatches.get(row);
  if (watch === undefined) {
    watch =
      resolveT3McpSummaryAction(item.toolName, item.input) === "watch-pr"
        ? startedPullRequestWatch({ input: item.input, output: item.output })
        : null;
    startedWatches.set(row, watch);
  }
  // A fork inherits the call but not the watch, and a call can watch for another thread.
  return row.sourceThreadId === threadId && (watch?.threadId ?? threadId) === threadId
    ? watch
    : null;
}

function isWatched(watch: StartedWatch, watched: ReadonlyArray<ThreadPullRequestLink>): boolean {
  const target =
    watch.url === undefined ? null : sourceControlClients.parseChangeRequestUrl(watch.url);
  if (target !== null) {
    const key = threadPullRequestKeyOf(target.link);
    return watched.some((link) => {
      if (threadPullRequestKeyOf(link) === key) return true;
      const canonical = sourceControlClients.parseChangeRequestUrl(link.url);
      return canonical !== null && threadPullRequestKeyOf(canonical.link) === key;
    });
  }
  return typeof watch.number === "number"
    ? watched.some((link) => link.number === watch.number)
    : watched.length > 0;
}

/**
 * Marks watch calls whose watch is over, so their rows stop saying "Watching". The call itself
 * never changes, so only the thread's links say whether its watch still runs.
 */
export function presentEndedPullRequestWatches(
  rows: ReadonlyArray<Row>,
  links: ReadonlyArray<ThreadPullRequestLink> | undefined,
  threadId: ThreadId,
): ReadonlyArray<Row> {
  if (links === undefined) return rows;
  const previous = presented.get(rows);
  if (previous?.links === links && previous.threadId === threadId) return previous.rows;
  const watched = links.filter((link) => link.watch !== undefined);
  let marked: Array<Row> | null = null;
  rows.forEach((row, index) => {
    const watch = startedWatchOf(row, threadId);
    if (watch === null || row.item.type !== "dynamic_tool") return;
    const finished = DateTime.toEpochMillis(row.item.completedAt ?? row.item.updatedAt);
    if (
      isWatched(
        watch,
        watched.filter((link) => Date.parse(link.watch!.startedAt) <= finished),
      )
    )
      return;
    let ended = endedRows.get(row);
    if (ended === undefined) {
      ended = { ...row, item: { ...row.item, output: watch.output } };
      endedRows.set(row, ended);
    }
    marked ??= rows.slice();
    marked[index] = ended;
  });
  const next = marked ?? rows;
  const result = previous && arrayElementsEqual(previous.rows, next) ? previous.rows : next;
  presented.set(rows, { links, threadId, rows: result });
  return result;
}

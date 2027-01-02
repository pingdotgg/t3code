/* The "while you were away" slide's lanes: shared by every client that draws it. */

import type { WrappedReport } from "@t3tools/shared/wrappedReport";

export type AwayRun = NonNullable<WrappedReport["away"]>["spans"][number];

/** Every run in a lane that is free when it starts: its thread's last one, or else the first. */
export function awayLanes(spans: ReadonlyArray<AwayRun>): ReadonlyArray<ReadonlyArray<AwayRun>> {
  const lanes: AwayRun[][] = [];
  for (const span of spans) {
    const free = lanes.filter((lane) => lane.at(-1)!.endedAt <= span.startedAt);
    const lane = free.find((entry) => entry.at(-1)!.threadId === span.threadId) ?? free[0];
    if (lane) lane.push(span);
    else lanes.push([span]);
  }
  return lanes;
}

export const AWAY_THREAD_COLORS = ["#06281D", "#0B6B4B", "#12A572", "#57D3A0"] as const;

/**
 * The moment a pointer reads at `share` of the break. Steps of a two-hundredth keep a moving
 * pointer from drawing the same picture again.
 */
export const awayMoment = (away: NonNullable<WrappedReport["away"]>, share: number) =>
  away.startedAt +
  (Math.floor(Math.min(0.9999, Math.max(0, share)) * 200) / 200) * (away.endedAt - away.startedAt);

/** The threads that every client shows a title for while a pointer is on one. */
export const wrappedTitledThreads = ({
  away,
  longestThread,
  workday,
}: WrappedReport): ReadonlyArray<string> =>
  Array.from(
    new Set(
      [
        ...(away?.spans ?? []),
        ...(longestThread ? [longestThread] : []),
        ...(workday?.threads ?? []),
      ].map(({ threadId }) => threadId),
    ),
  );

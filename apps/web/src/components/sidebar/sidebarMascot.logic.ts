import type { AgentMoodSummary } from "@dume/client-runtime/state/agent-mood";
import { n, part, plural, type useGT } from "gt-react";

/** What all agents are doing, in words. */
export function agentMoodLabel(summary: AgentMoodSummary, gt: ReturnType<typeof useGT>): string {
  const { count } = summary;
  switch (summary.mood) {
    case "needs-you":
      return gt`${plural({ count }, { one: part`${n} needs you`, other: part`${n} need you` })}`;
    case "failed":
      return gt`${{ count }} failed`;
    case "working":
      return gt`${{ count }} working`;
    case "done":
      return gt`${{ count }} finished`;
    case "ready":
      return gt({ context: "no agent is running, but one ran recently" })`Ready`;
    case "asleep":
      if (summary.asleepReason === "disconnected") return gt`Not connected`;
      if (summary.asleepReason === "usage-limit") {
        return gt`${plural(
          { count },
          {
            one: part`${n} waiting for its usage limit`,
            other: part`${n} waiting for their usage limits`,
          },
        )}`;
      }
      return gt`Nothing running`;
  }
}

/** The mascot chirps again when another thread needs the user while one already does. */
export function nextPlayKey(
  playKey: number,
  previous: AgentMoodSummary,
  next: AgentMoodSummary,
): number {
  if (previous.mood !== "needs-you" || next.mood !== "needs-you") return playKey;
  return next.needsYouKeys.some((key) => !previous.needsYouKeys.includes(key))
    ? playKey + 1
    : playKey;
}

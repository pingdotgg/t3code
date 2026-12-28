import type {
  HostPressureAgent,
  MemoryRun,
  MemoryRunKind,
} from "@t3tools/contracts/resourceTelemetry";
import { msg, part, select } from "gt-i18n";

import type { RelativeTimeSentence } from "./relativeTime.ts";

/** Slower growth than this is noise, not worth saying. */
const NOTABLE_GROWTH_BYTES_PER_MINUTE = 100_000_000;
const SHOWN_RUNS = 3;

export function memoryRunKindLabel(kind: MemoryRunKind) {
  switch (kind) {
    case "test":
      return msg("Test run");
    case "build":
      return msg("Build");
    case "dev-server":
      return msg("Dev server");
    case "command":
      return msg("Command");
    case "helper":
      return msg("Helper");
    case "agent":
      return msg("Agent");
  }
}

export type StoppableMemoryRunKind = Exclude<MemoryRunKind, "helper" | "agent">;

export function memoryStopRunLabel(kind: StoppableMemoryRunKind) {
  switch (kind) {
    case "test":
      return msg("Stop test run");
    case "build":
      return msg("Stop build");
    case "dev-server":
      return msg("Stop dev server");
    case "command":
      return msg("Stop command");
  }
}

const notableGrowth = (growth: number | null) =>
  growth !== null && growth >= NOTABLE_GROWTH_BYTES_PER_MINUTE ? growth : null;

const isStoppable = (
  run: MemoryRun,
): run is MemoryRun & { readonly kind: StoppableMemoryRunKind } =>
  run.kind !== "helper" && run.kind !== "agent";

/**
 * What to show about an agent's memory. Null when the server cannot say (an older one), so callers
 * keep their plain usage sentence.
 */
export function hostPressureMemoryDisplay(agent: HostPressureAgent, now: number) {
  const memory = agent.memory;
  if (memory === undefined) return null;
  const largestFirst = [...memory.runs].sort((a, b) => b.memoryBytes - a.memoryBytes);
  return {
    memoryBytes: agent.memoryBytes,
    /** Null unless it is growing fast enough to mention. */
    growthBytesPerMinute: notableGrowth(memory.growthBytesPerMinute),
    /** When the thread started standing out; see {@link memoryStandingOutSince}. */
    since: memory.since,
    durationMs: Math.max(0, now - memory.since),
    lastAction: memory.lastAction ?? null,
    runs: largestFirst.slice(0, SHOWN_RUNS).map((run) => ({
      ...run,
      kindLabel: memoryRunKindLabel(run.kind),
      growthBytesPerMinute: notableGrowth(run.growthBytesPerMinute),
    })),
    /** The run the stop action ends: never the agent or a helper it started for itself. */
    stopTarget: largestFirst.find(isStoppable) ?? null,
  };
}

/** "Started standing out 5m ago.", for `formatRelativeTimeSentence`. */
export const memoryStandingOutSince: RelativeTimeSentence = ({ unit, count }) =>
  msg`${select(
    { unit },
    {
      now: "Started standing out just now.",
      minutes: part`Started standing out ${{ count }}m ago.`,
      hours: part`Started standing out ${{ count }}h ago.`,
      other: part`Started standing out ${{ count }}d ago.`,
    },
  )}`;

/** One line for a tooltip or screen reader. Null like {@link hostPressureMemoryDisplay}. */
export function hostPressureMemorySummary(
  agent: HostPressureAgent,
  formatBytes: (bytes: number) => string,
) {
  const display = hostPressureMemoryDisplay(agent, 0);
  if (display === null) return null;
  const name = display.runs[0]?.label ?? agent.agent;
  const usage = formatBytes(display.memoryBytes);
  return display.growthBytesPerMinute === null
    ? msg`${{ name }}: this thread is using ${{ usage }} of memory.`
    : msg`${{ name }}: this thread is using ${{ usage }} of memory, growing ${{ growth: formatBytes(display.growthBytesPerMinute) }} a minute.`;
}

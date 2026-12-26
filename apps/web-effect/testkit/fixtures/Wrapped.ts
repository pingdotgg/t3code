import type { WrappedHistory } from "@t3tools/contracts/wrapped";

const DAY_MS = 86_400_000;
const FIRST_DAY = Date.parse("2026-12-01T00:00:00.000Z");

/**
 * A year with one thread on one model: two prompts a day for two weeks of December, past
 * Wrapped's minimum, so the story has a start, its main model, its hours and a title.
 */
export const WRAPPED_HISTORY: WrappedHistory = {
  threads: ["thread-wrapped"],
  models: [{ name: "Claude Opus 5", family: "claude" }],
  prompts: Array.from({ length: 14 }, (_, day) => [
    { t: 0, at: FIRST_DAY + day * DAY_MS + 10 * 3_600_000, f: "claude" as const, m: 0 },
    { t: 0, at: FIRST_DAY + day * DAY_MS + 15 * 3_600_000, f: "claude" as const, m: 0 },
  ]).flat(),
  settled: [[0, FIRST_DAY + 14 * DAY_MS]],
  turns: [],
  tasks: [],
};

/** A year too short to tell: fewer prompts than Wrapped's minimum. */
export const SHORT_WRAPPED_HISTORY: WrappedHistory = {
  ...WRAPPED_HISTORY,
  prompts: WRAPPED_HISTORY.prompts.slice(0, 4),
};

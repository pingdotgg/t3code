import * as DateTime from "effect/DateTime";
import { describe, expect, it } from "vite-plus/test";
import { subagentCardElapsed } from "./subagent-card-presentation";

describe("subagent card", () => {
  const start = DateTime.makeUnsafe("2026-09-21T12:00:00Z");
  const end = DateTime.makeUnsafe("2026-09-21T12:01:00Z");
  const later = DateTime.makeUnsafe("2026-09-21T12:02:00Z");
  const done = { status: "completed" as const, startedAt: start, completedAt: end };

  it("counts live work but never uses a settled agent's age as its duration", () => {
    const elapsed = (agents: Parameters<typeof subagentCardElapsed>[0], nowMs: number) =>
      subagentCardElapsed(agents, nowMs, undefined, "en");
    const unfinished = { ...done, completedAt: null };
    expect(elapsed([unfinished], DateTime.toEpochMillis(later))).toBeNull();
    expect(elapsed([{ ...unfinished, status: "running" }], DateTime.toEpochMillis(later))).toBe(
      "2m 0s",
    );
    expect(elapsed([{ ...unfinished, status: "idle" }], DateTime.toEpochMillis(later))).toBeNull();
    expect(elapsed([{ ...done, startedAt: null }], DateTime.toEpochMillis(later))).toBeNull();
  });
});

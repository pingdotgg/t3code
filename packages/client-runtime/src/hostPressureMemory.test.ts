import { ThreadId } from "@t3tools/contracts/baseSchemas";
import type { MemoryRun, MemoryRunKind } from "@t3tools/contracts/resourceTelemetry";
import { describe, expect, it } from "vite-plus/test";

import { hostPressureMemoryDisplay } from "./hostPressureMemory.ts";

const run = (kind: MemoryRunKind, memoryBytes: number): MemoryRun => ({
  runId: kind,
  kind,
  label: kind,
  memoryBytes,
  growthBytesPerMinute: 1_000_000,
  startedAt: 0,
});

describe("hostPressureMemoryDisplay", () => {
  it("targets the largest stoppable run, never the agent or its helper, and drops slow growth", () => {
    const display = hostPressureMemoryDisplay(
      {
        threadId: ThreadId.make("thread"),
        agent: "codex",
        memoryBytes: 10,
        cpuCores: null,
        memory: {
          since: 1_000,
          growthBytesPerMinute: -500_000_000,
          runs: [run("agent", 9), run("helper", 8), run("command", 2), run("build", 3)],
        },
      },
      61_000,
    );
    expect(display?.stopTarget?.runId).toBe("build");
    expect(display?.runs.map((entry) => entry.runId)).toEqual(["agent", "helper", "build"]);
    expect(display?.growthBytesPerMinute).toBeNull();
    expect(display?.durationMs).toBe(60_000);
  });
});

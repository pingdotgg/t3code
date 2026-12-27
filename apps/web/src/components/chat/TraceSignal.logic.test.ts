import { describe, expect, it } from "vite-plus/test";

import {
  busyLight,
  TRACE_PULSE_MS,
  TRACE_PULSE_STEP_MS,
  traceGroupPattern,
  tracePattern,
  tracePulseKeyframes,
  tracePulseLevel,
} from "./TraceSignal.logic";

const read = { itemType: "dynamic_tool", toolSurface: "browser", tone: "tool", label: "Browse" };
const command = { itemType: "command_execution", tone: "tool", label: "Ran", command: "pnpm test" };
const thought = { itemType: "reasoning", tone: "thinking", label: "Thought" };
const pattern = (...entries: ReadonlyArray<object>) => traceGroupPattern(entries as never);

it("lights every cell in turn and loops without a jump", () => {
  const { durationMs, levels } = busyLight();
  expect(durationMs).toBeGreaterThan(6_000);
  expect(levels).toHaveLength(9);
  for (const cell of levels) {
    expect(Math.max(...cell)).toBeGreaterThan(0.7);
    expect(Math.min(...cell)).toBeLessThan(0.3);
    expect(cell.at(-1)).toBe(cell[0]);
  }
});

it("reads a pulse's light from the shared clock, matching its keyframes", () => {
  for (const { offset, opacity } of tracePulseKeyframes) {
    expect(tracePulseLevel(0, offset! * TRACE_PULSE_MS)).toBeCloseTo(opacity as number, 3);
  }
  // A later phase shows what the first showed one step before, in every cycle.
  expect(tracePulseLevel(3, 5_000 + 3 * TRACE_PULSE_STEP_MS)).toBeCloseTo(
    tracePulseLevel(0, 5_000),
    6,
  );
});

describe("trace marks", () => {
  it("distinguishes commands from other actions", () => {
    expect(tracePattern("brain")).toBe("think");
    expect(tracePattern("eye")).toBe("look");
    expect(tracePattern("globe")).toBe("look");
    expect(tracePattern("square-pen")).toBe("work");
    expect(tracePattern("terminal")).toBe("command");
    expect(tracePattern("code")).toBe("command");
    expect(tracePattern("pull-request")).toBe("work");
    expect(tracePattern("bot")).toBe("wait");
  });

  it("distinguishes history from the individual steps inside it", () => {
    expect(pattern(thought)).toBe("think");
    expect(pattern(thought, read)).toBe("group");
    expect(pattern(command, command)).toBe("group");
    expect(pattern(read, read, command, thought)).toBe("group");
  });
});

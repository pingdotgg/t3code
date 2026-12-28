import { describe, expect, it } from "vite-plus/test";
import {
  formatProgressEta,
  formatProgressRate,
  parseDurationTokenToSeconds,
  parseTerminalProgressChunk,
  updateEwmaEta,
  summarizeProgress,
  upsertProgressLane,
} from "./progressReporter.ts";

describe("progressReporter", () => {
  it("parses OSC 9;4 sequences with state, percent, and label", () => {
    const active = parseTerminalProgressChunk("\u001b]9;4;1;42;Building oneios\u0007");
    expect(active).toEqual({
      source: "osc",
      state: "normal",
      percent: 42,
      label: "Building oneios",
    });

    const cleared = parseTerminalProgressChunk("\u001b]9;4;0\u001b\\");
    expect(cleared?.clear).toBe(true);
    expect(cleared?.state).toBe("completed");
  });

  it("parses Android ROM / Ninja, git clone, wget, rsync, and curl output", () => {
    const rom = parseTerminalProgressChunk("[ 42% 420/1000] target C++: libsurfaceflinger");
    expect(rom?.percent).toBe(42);
    expect(rom?.current).toBe(420);
    expect(rom?.total).toBe(1000);
    expect(rom?.detail).toContain("libsurfaceflinger");

    const git = parseTerminalProgressChunk("Receiving objects:  65% (650/1000), 12.4 MiB");
    expect(git?.percent).toBe(65);
    expect(git?.label).toBe("git receiving objects");

    const wget = parseTerminalProgressChunk(
      " 50%[=========>        ] 120.5M  14.2MB/s    eta 1m 20s",
    );
    expect(wget?.percent).toBe(50);
    expect(wget?.etaSeconds).toBe(80);

    const rsync = parseTerminalProgressChunk("  1,234,567  75%   42.10MB/s    0:00:15");
    expect(rsync?.percent).toBe(75);
    expect(rsync?.etaSeconds).toBe(15);

    const curl = parseTerminalProgressChunk("################                      44.5%");
    expect(curl?.percent).toBe(44.5);
  });

  it("smooths ETA with EWMA and formats human durations", () => {
    const t0 = updateEwmaEta(null, 10, 1000);
    expect(t0.etaSeconds).toBeNull();
    const t1 = updateEwmaEta(t0.next, 20, 6000); // +10% in 5s => 2%/s => 40s left
    expect(t1.etaSeconds).toBe(40);
    expect(formatProgressEta(t1.etaSeconds)).toBe("40s");
    expect(formatProgressEta(135)).toBe("2m 15s");
    expect(formatProgressRate(48.2 * 1024 ** 2, "bytes")).toBe("48.2 MB/s");
    expect(formatProgressRate(24, "targets/s")).toBe("24 targets/s");
    expect(parseDurationTokenToSeconds("1h2m3s")).toBe(3723);
  });
});

it("keeps sibling lanes, weights determinate totals, and rolls up concurrent work", () => {
  const lane = {
    id: "a",
    label: "A",
    detail: null,
    state: "normal",
    percent: 20,
    current: 2,
    total: 10,
    unit: null,
    etaSeconds: 60,
    resources: { cpuPercent: 90, memoryBytes: 120 },
    startedAt: "",
    updatedAt: "",
  } as const;
  const b = {
    ...lane,
    id: "b",
    percent: 80,
    total: 30,
    etaSeconds: 100,
    resources: { cpuPercent: 30, threadCount: 9 },
  };
  const both = upsertProgressLane([lane], b);
  expect(summarizeProgress(both)).toEqual({
    percent: 65,
    etaSeconds: 100,
    resources: { cpuPercent: 100, memoryBytes: 120, threadCount: 9 },
  });
  expect(summarizeProgress(upsertProgressLane(both, { ...lane, total: null })).percent).toBe(50);
  expect(summarizeProgress([lane, { ...b, state: "paused" }]).etaSeconds).toBeNull();
  expect(summarizeProgress([lane, { ...b, etaSeconds: null }]).etaSeconds).toBeNull();
  expect(
    summarizeProgress([
      { ...lane, pid: 123 },
      { ...b, pid: 123 },
    ]).resources,
  ).toEqual(lane.resources);
  const done = upsertProgressLane(both, { ...b, state: "completed" });
  expect(summarizeProgress(done)).toEqual({
    percent: 80,
    etaSeconds: 60,
    resources: lane.resources,
  });
  expect(summarizeProgress([...both, { ...lane, percent: null, total: null }]).percent).toBe(50);
  const almost = parseTerminalProgressChunk("[9999/10000] Building framework");
  expect(almost?.state).toBe("normal");
  expect(almost?.percent).toBe(99.9);
});

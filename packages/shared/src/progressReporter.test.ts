import { describe, expect, it } from "vite-plus/test";
import {
  formatProgressEta,
  parseDurationTokenToSeconds,
  parseTerminalProgressChunk,
  updateEwmaEta,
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
    expect(parseDurationTokenToSeconds("1h2m3s")).toBe(3723);
  });
});

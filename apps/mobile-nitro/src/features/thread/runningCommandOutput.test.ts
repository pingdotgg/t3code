import { describe, expect, it } from "@effect/vitest";
import { normalizeTerminalOutput } from "@t3tools/shared/terminalOutput";

import { runningCommandOutput } from "./runningCommandOutput.ts";

describe("runningCommandOutput", () => {
  const launch = `header\n${`${"x".repeat(2048)}\n`.repeat(34)}`;

  it("shows the whole stream while nothing was dropped", () => {
    expect(runningCommandOutput(normalizeTerminalOutput("ready\n"), null)).toBe("ready\n");
    expect(runningCommandOutput(normalizeTerminalOutput(""), null)).toBeNull();
  });

  it("keeps the stored output when the stream only dropped text the row still has", () => {
    const live = normalizeTerminalOutput(launch);
    expect(live.truncated).toBe(true);
    expect(runningCommandOutput(live, launch)).toBe(launch);
  });

  it("marks the cut once the stream has moved past the stored output", () => {
    const live = normalizeTerminalOutput(`${launch}later\n`);
    const shown = runningCommandOutput(live, launch);
    expect(shown?.startsWith("…\n")).toBe(true);
    expect(shown?.endsWith("later\n")).toBe(true);
    expect(runningCommandOutput(live, null)).toBe(shown);
  });
});

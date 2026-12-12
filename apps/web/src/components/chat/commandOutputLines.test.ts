import { EMPTY_TERMINAL_OUTPUT, appendTerminalOutput } from "@t3tools/shared/terminalOutput";
import { describe, expect, it } from "vite-plus/test";

import { cachedLineChars, resolveOutputLines, splitTerminalLines } from "./commandOutputLines";

describe("command output line cache", () => {
  it("does not keep each streamed version of a long colored line", () => {
    let state = appendTerminalOutput(EMPTY_TERMINAL_OUTPUT, `\u001b[31m${"x".repeat(60_000)}`);
    const before = cachedLineChars();
    for (let index = 0; index < 200; index += 1) {
      state = appendTerminalOutput(state, String(index).padStart(8, "0"));
      resolveOutputLines(splitTerminalLines(state.text), "dark");
    }
    expect(cachedLineChars() - before).toBeLessThan(60_000);
  });
});

import { describe, expect, it } from "vite-plus/test";

import { resolveModifiedTerminalInput } from "./terminalInput.ts";

describe("resolveModifiedTerminalInput", () => {
  it.each([" ", "@"])("sends NUL for ctrl+%j", (data) => {
    expect(resolveModifiedTerminalInput({ data, modifier: "ctrl", hostPlatform: "linux" })).toEqual(
      { kind: "write", data: "\u0000" },
    );
  });
});

import { describe, expect, it } from "vite-plus/test";

import { parseStandaloneWorkModeCommand } from "./workModes";

describe("parseStandaloneWorkModeCommand", () => {
  it("parses a standalone /plan command", () => {
    expect(parseStandaloneWorkModeCommand(" /plan ")).toBe("plan");
  });

  it("maps /default to build and keeps the other work modes", () => {
    expect(parseStandaloneWorkModeCommand("/default")).toBe("build");
    expect(parseStandaloneWorkModeCommand("/build")).toBe("build");
    expect(parseStandaloneWorkModeCommand("/debug")).toBe("debug");
    expect(parseStandaloneWorkModeCommand("/swarm")).toBe("swarm");
    expect(parseStandaloneWorkModeCommand("/PLAN")).toBe("plan");
  });

  it("ignores slash commands with extra message text", () => {
    expect(parseStandaloneWorkModeCommand("/plan explain this")).toBeNull();
  });
});

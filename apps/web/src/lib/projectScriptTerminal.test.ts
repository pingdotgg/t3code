import { describe, expect, it } from "vite-plus/test";

import { reusableProjectScriptTerminals } from "./projectScriptTerminal";

describe("reusableProjectScriptTerminals", () => {
  it.each([
    {
      name: "never reuses a right-panel terminal, even when stale in drawer state",
      drawerTerminalIds: ["term-1"],
      activeTerminalId: "term-1",
      panelTerminalIds: ["term-1"],
      runningTerminalIds: [],
      expected: [],
    },
    {
      name: "tries the active idle drawer terminal first, then the others in order",
      drawerTerminalIds: ["term-1", "term-2", "term-3"],
      activeTerminalId: "term-2",
      panelTerminalIds: [],
      runningTerminalIds: [],
      expected: ["term-2", "term-1", "term-3"],
    },
    {
      name: "falls back to another idle drawer terminal when the active one is busy",
      drawerTerminalIds: ["term-1", "term-2"],
      activeTerminalId: "term-1",
      panelTerminalIds: [],
      runningTerminalIds: ["term-1"],
      expected: ["term-2"],
    },
    {
      name: "finds nothing when every drawer terminal is busy",
      drawerTerminalIds: ["term-1"],
      activeTerminalId: "term-1",
      panelTerminalIds: [],
      runningTerminalIds: ["term-1"],
      expected: [],
    },
    {
      name: "skips an idle terminal whose close is still pending",
      drawerTerminalIds: ["term-1"],
      activeTerminalId: "term-1",
      panelTerminalIds: [],
      runningTerminalIds: [],
      closingTerminalIds: ["term-1"],
      expected: [],
    },
    {
      name: "leaves a finished worktree setup shell alone: reopening it restarts the shell and clears its output",
      drawerTerminalIds: ["setup-prepare-demo"],
      activeTerminalId: "setup-prepare-demo",
      panelTerminalIds: [],
      runningTerminalIds: [],
      expected: [],
    },
    {
      name: "leaves a settle script's shell alone",
      drawerTerminalIds: ["settle-cleanup-1a2b3c4d", "term-2"],
      activeTerminalId: "settle-cleanup-1a2b3c4d",
      panelTerminalIds: [],
      runningTerminalIds: [],
      expected: ["term-2"],
    },
  ])("$name", ({ panelTerminalIds, closingTerminalIds = [], expected, ...input }) => {
    expect(
      reusableProjectScriptTerminals({
        ...input,
        panelTerminalIds: new Set(panelTerminalIds),
        closingTerminalIds,
      }),
    ).toEqual(expected);
  });
});

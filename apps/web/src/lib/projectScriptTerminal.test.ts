import { describe, expect, it } from "vite-plus/test";

import { EnvironmentId, ThreadId } from "@t3tools/contracts";

import {
  findReusableProjectScriptTerminal,
  isProjectScriptTerminalReady,
  markProjectScriptTerminalReady,
  noteTerminalUserInput,
} from "./projectScriptTerminal";

describe("findReusableProjectScriptTerminal", () => {
  it.each([
    {
      name: "never reuses a right-panel terminal, even when stale in drawer state",
      drawerTerminalIds: ["term-1"],
      activeTerminalId: "term-1",
      panelTerminalIds: ["term-1"],
      runningTerminalIds: [],
      expected: null,
    },
    {
      name: "reuses the active idle drawer terminal",
      drawerTerminalIds: ["term-1", "term-2"],
      activeTerminalId: "term-2",
      panelTerminalIds: [],
      runningTerminalIds: [],
      expected: "term-2",
    },
    {
      name: "falls back to another idle drawer terminal when the active one is busy",
      drawerTerminalIds: ["term-1", "term-2"],
      activeTerminalId: "term-1",
      panelTerminalIds: [],
      runningTerminalIds: ["term-1"],
      expected: "term-2",
    },
    {
      name: "finds nothing when every drawer terminal is busy",
      drawerTerminalIds: ["term-1"],
      activeTerminalId: "term-1",
      panelTerminalIds: [],
      runningTerminalIds: ["term-1"],
      expected: null,
    },
    {
      name: "skips an idle terminal whose prompt state is not known to be clean",
      drawerTerminalIds: ["term-1", "term-2"],
      activeTerminalId: "term-1",
      panelTerminalIds: [],
      runningTerminalIds: [],
      readyTerminalIds: ["term-2"],
      expected: "term-2",
    },
    {
      name: "skips an idle terminal whose close is still pending",
      drawerTerminalIds: ["term-1"],
      activeTerminalId: "term-1",
      panelTerminalIds: [],
      runningTerminalIds: [],
      closingTerminalIds: ["term-1"],
      expected: null,
    },
  ])(
    "$name",
    ({ panelTerminalIds, closingTerminalIds = [], readyTerminalIds, expected, ...input }) => {
      expect(
        findReusableProjectScriptTerminal({
          ...input,
          panelTerminalIds: new Set(panelTerminalIds),
          closingTerminalIds,
          isReady: (terminalId) => readyTerminalIds?.includes(terminalId) ?? true,
        }),
      ).toBe(expected);
    },
  );
});

describe("project script terminal readiness", () => {
  const target = {
    environmentId: EnvironmentId.make("env-1"),
    threadId: ThreadId.make("thread-1"),
    terminalId: "term-1",
  };

  it("keeps a terminal ready through input to a running command, not input at the prompt", () => {
    expect(isProjectScriptTerminalReady(target)).toBe(false);
    markProjectScriptTerminalReady(target);
    noteTerminalUserInput(target, true);
    expect(isProjectScriptTerminalReady(target)).toBe(true);
    noteTerminalUserInput(target, false);
    expect(isProjectScriptTerminalReady(target)).toBe(false);
  });
});

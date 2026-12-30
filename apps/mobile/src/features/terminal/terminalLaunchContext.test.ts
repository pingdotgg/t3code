import { describe, expect, it } from "vite-plus/test";

import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";

import {
  claimStagedProjectScriptLaunch,
  resolveTerminalOpenLocation,
  stagePendingTerminalLaunch,
  takePendingTerminalLaunch,
} from "./terminalLaunchContext";

it("runs a project script once while its launch is open, and again if it was never opened", () => {
  const target = {
    environmentId: EnvironmentId.make("environment"),
    threadId: ThreadId.make("thread"),
    terminalId: "term-1",
  };
  const request = () => {
    const onInitialInputDone = claimStagedProjectScriptLaunch({
      ...target,
      script: { id: "dev", command: "pnpm dev" },
    });
    if (!onInitialInputDone) return false;
    stagePendingTerminalLaunch({
      target,
      launch: { cwd: "/repo", worktreePath: null, initialInput: "pnpm dev\r", onInitialInputDone },
    });
    return true;
  };

  // No terminal screen took the first launch, so it does not hold the script.
  expect(request()).toBe(true);
  expect(request()).toBe(true);

  const opened = takePendingTerminalLaunch(target);
  expect(request()).toBe(false);
  opened?.onInitialInputDone?.();
  expect(request()).toBe(true);
  takePendingTerminalLaunch(target)?.onInitialInputDone?.();
});

describe("resolveTerminalOpenLocation", () => {
  it("preserves the running terminal snapshot cwd when attaching to an existing session", () => {
    expect(
      resolveTerminalOpenLocation({
        terminalLocation: null,
        activeSessionLocation: {
          cwd: "/repo/worktrees/feature",
          worktreePath: "/repo/worktrees/feature",
        },
        workspaceRoot: "/repo/root",
        threadShellWorktreePath: null,
        threadDetailWorktreePath: "/repo/worktrees/other",
      }),
    ).toEqual({
      cwd: "/repo/worktrees/feature",
      worktreePath: "/repo/worktrees/feature",
    });
  });

  it("preserves checkout cwd and identity from the selected terminal or active session", () => {
    const checkout = { cwd: "/repo/root/packages/app", worktreePath: null };
    const threadLocation = {
      workspaceRoot: "/repo/root",
      threadShellWorktreePath: "/repo/worktrees/feature",
      threadDetailWorktreePath: "/repo/worktrees/feature",
    };

    expect(
      resolveTerminalOpenLocation({
        ...threadLocation,
        terminalLocation: checkout,
        activeSessionLocation: {
          cwd: "/repo/worktrees/other",
          worktreePath: "/repo/worktrees/other",
        },
      }),
    ).toEqual(checkout);

    expect(
      resolveTerminalOpenLocation({
        ...threadLocation,
        terminalLocation: null,
        activeSessionLocation: checkout,
      }),
    ).toEqual(checkout);
  });
});

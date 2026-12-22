import { mSource } from "gt-react";
import { describe, expect, it, vi } from "vite-plus/test";
import {
  applyTerminalAttachStreamEvent,
  combineTerminalSessionState,
  EMPTY_TERMINAL_BUFFER_STATE,
  INITIAL_TERMINAL_OUTPUT_CURSOR,
  nextTerminalAttachSeedState,
} from "@t3tools/client-runtime/state/terminal";

import {
  synchronizeTerminalOutput,
  terminalContextMenuItems,
  terminalPathOpenTarget,
} from "./ThreadTerminalDrawer";

describe("terminal selection menus", () => {
  it("labels the copy action for the link under the pointer", () => {
    expect(
      terminalContextMenuItems(mSource, { hasSelection: false, link: "https://t3.codes" }).map(
        ({ id, label }) => [id, label],
      ),
    ).toContainEqual(["copy-link", "Copy link"]);
    expect(
      terminalContextMenuItems(mSource, { hasSelection: false, link: "/workspace/project" }).map(
        ({ id, label }) => [id, label],
      ),
    ).toContainEqual(["copy-link", "Copy path"]);
    expect(
      terminalContextMenuItems(mSource, { hasSelection: false, link: "https://t3.codes" }).map(
        ({ id }) => id,
      ),
    ).toEqual(["add-to-chat", "copy", "copy-link", "paste", "select-all", "scroll-to-bottom"]);
    expect(
      terminalContextMenuItems(mSource, { hasSelection: false, link: null }).map(({ id }) => id),
    ).toEqual(["add-to-chat", "copy", "paste", "select-all", "scroll-to-bottom"]);
  });
});

describe("terminal path links", () => {
  it.each(["remote-links", "remote-unavailable"] as const)(
    "keeps paths in T3 Code instead of launching an editor on a %s environment",
    (mode) => {
      expect(terminalPathOpenTarget(mode)).toBe("app");
    },
  );

  it("preserves the preferred editor for a local environment", () => {
    expect(terminalPathOpenTarget("local-exec")).toBe("environment-editor");
  });

  it("stays in T3 Code while the environment location is unresolved", () => {
    expect(terminalPathOpenTarget("local-exec", false)).toBe("app");
  });
});

it("retains visible output and selection until a replacement subscription receives its snapshot", () => {
  const terminal = {
    resetAndWrite: vi.fn(),
    write: vi.fn(),
    getSelection: vi.fn(() => "selected"),
    getSelectionCellCount: vi.fn(() => 8),
    clearSelection: vi.fn(),
  };
  const snapshot = {
    threadId: "thread",
    terminalId: "term-1",
    cwd: "/repo",
    worktreePath: null,
    status: "running" as const,
    pid: 123,
    history: "host output",
    exitCode: null,
    exitSignal: null,
    label: "Terminal 1",
    updatedAt: "2026-09-05T00:00:00.000Z",
  };
  const attached = applyTerminalAttachStreamEvent(nextTerminalAttachSeedState(), {
    type: "snapshot",
    snapshot,
  });
  const cursor = synchronizeTerminalOutput(terminal, attached, INITIAL_TERMINAL_OUTPUT_CURSOR);
  expect(terminal.resetAndWrite).toHaveBeenLastCalledWith("host output");
  terminal.resetAndWrite.mockClear();
  terminal.clearSelection.mockClear();

  const pending = combineTerminalSessionState(
    { ...snapshot, hasRunningSubprocess: false },
    EMPTY_TERMINAL_BUFFER_STATE,
  );
  expect(pending.status).toBe("running");
  expect(synchronizeTerminalOutput(terminal, pending, cursor)).toBe(cursor);
  expect(terminal.resetAndWrite).not.toHaveBeenCalled();
  expect(terminal.write).not.toHaveBeenCalled();
  expect(terminal.clearSelection).not.toHaveBeenCalled();

  const observed = applyTerminalAttachStreamEvent(nextTerminalAttachSeedState(), {
    type: "snapshot",
    snapshot: { ...snapshot, history: "host output\nobserved output" },
  });
  const observedCursor = synchronizeTerminalOutput(terminal, observed, cursor);
  expect(terminal.resetAndWrite).toHaveBeenLastCalledWith("host output\nobserved output");

  const cleared = applyTerminalAttachStreamEvent(observed, {
    type: "cleared",
    threadId: "thread",
    terminalId: "term-1",
  });
  terminal.resetAndWrite.mockClear();
  synchronizeTerminalOutput(terminal, cleared, observedCursor);
  expect(terminal.resetAndWrite).not.toHaveBeenCalled();
  expect(terminal.write).toHaveBeenLastCalledWith("\u001b[H\u001b[2J\u001b[3J");
});

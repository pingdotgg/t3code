import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { beforeEach, expect, it } from "vite-plus/test";

import { selectThreadRightPanelState, useRightPanelStore } from "../rightPanelStore";
import { selectThreadTerminalUiState, useTerminalUiStateStore } from "../terminalUiStateStore";
import { revealThreadTerminal } from "./revealThreadTerminal";

const threadRef = scopeThreadRef(EnvironmentId.make("local"), ThreadId.make("settled-thread"));

beforeEach(() => {
  useTerminalUiStateStore.setState({
    terminalUiStateByThreadKey: {},
    suppressedTerminalIdsByThreadKey: {},
  });
  useRightPanelStore.setState({ byThreadKey: {} });
});

it("reopens the existing panel and selects a running terminal in its split", () => {
  const panels = useRightPanelStore.getState();
  panels.openTerminal(threadRef, "terminal-1");
  const surfaceId = selectThreadRightPanelState(
    useRightPanelStore.getState().byThreadKey,
    threadRef,
  ).activeSurfaceId!;
  panels.splitTerminal(threadRef, surfaceId, "setup-install");
  panels.activateTerminal(threadRef, surfaceId, "terminal-1");
  panels.close(threadRef);

  revealThreadTerminal(threadRef, "setup-install", { sheetLayout: false });
  expect(
    selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, threadRef),
  ).toMatchObject({
    isOpen: true,
    activeSurfaceId: surfaceId,
    surfaces: [
      {
        terminalIds: ["terminal-1", "setup-install"],
        activeTerminalId: "setup-install",
      },
    ],
  });
  expect(
    selectThreadTerminalUiState(
      useTerminalUiStateStore.getState().terminalUiStateByThreadKey,
      threadRef,
    ).terminalIds,
  ).toEqual([]);
});

it("unmaximizes the right panel when revealing a drawer terminal", () => {
  const panels = useRightPanelStore.getState();
  panels.open(threadRef, "diff");
  panels.setMaximized(threadRef, true);

  revealThreadTerminal(threadRef, "drawer-terminal", { sheetLayout: false });

  const panelState = selectThreadRightPanelState(
    useRightPanelStore.getState().byThreadKey,
    threadRef,
  );
  expect(panelState).toMatchObject({
    isOpen: true,
    activeSurfaceId: "diff",
  });
  expect(panelState.maximized).toBeUndefined();
  expect(
    selectThreadTerminalUiState(
      useTerminalUiStateStore.getState().terminalUiStateByThreadKey,
      threadRef,
    ),
  ).toMatchObject({
    terminalOpen: true,
    activeTerminalId: "drawer-terminal",
    terminalIds: ["drawer-terminal"],
  });
});

it("keeps a maximized right panel maximized when revealing a panel terminal", () => {
  const panels = useRightPanelStore.getState();
  panels.openTerminal(threadRef, "panel-terminal");
  panels.setMaximized(threadRef, true);

  revealThreadTerminal(threadRef, "panel-terminal", { sheetLayout: false });

  expect(
    selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, threadRef),
  ).toMatchObject({
    isOpen: true,
    maximized: true,
  });
  expect(
    selectThreadTerminalUiState(
      useTerminalUiStateStore.getState().terminalUiStateByThreadKey,
      threadRef,
    ).terminalIds,
  ).toEqual([]);
});

it("closes a sheet-layout right panel when revealing a drawer terminal", () => {
  const panels = useRightPanelStore.getState();
  panels.open(threadRef, "diff");
  panels.setMaximized(threadRef, true);

  revealThreadTerminal(threadRef, "drawer-terminal", { sheetLayout: true });

  const panelState = selectThreadRightPanelState(
    useRightPanelStore.getState().byThreadKey,
    threadRef,
  );
  expect(panelState.isOpen).toBe(false);
  expect(panelState.maximized).toBeUndefined();
  expect(
    selectThreadTerminalUiState(
      useTerminalUiStateStore.getState().terminalUiStateByThreadKey,
      threadRef,
    ),
  ).toMatchObject({ terminalOpen: true, activeTerminalId: "drawer-terminal" });
});

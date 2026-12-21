import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { beforeEach, expect, it } from "vite-plus/test";

import { usePopoutStore } from "../popout/popoutStore";
import { selectThreadRightPanelState, useRightPanelStore } from "../rightPanelStore";
import { selectThreadTerminalUiState, useTerminalUiStateStore } from "../terminalUiStateStore";
import { revealThreadTerminal } from "./revealThreadTerminal";

const threadRef = scopeThreadRef(EnvironmentId.make("local"), ThreadId.make("settled-thread"));
const remoteRef = scopeThreadRef(EnvironmentId.make("remote"), threadRef.threadId);

beforeEach(() => {
  useTerminalUiStateStore.setState({
    terminalUiStateByThreadKey: {},
    suppressedTerminalIdsByThreadKey: {},
  });
  useRightPanelStore.setState({ byThreadKey: {} });
  usePopoutStore.getState().resetForTests();
});

const panelState = () =>
  selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, threadRef);
const drawerState = () =>
  selectThreadTerminalUiState(
    useTerminalUiStateStore.getState().terminalUiStateByThreadKey,
    threadRef,
  );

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

it("reveals terminals in their own environment without changing another environment's drawer", () => {
  revealThreadTerminal(threadRef, "default", { sheetLayout: false });
  revealThreadTerminal(remoteRef, "setup-install", { sheetLayout: false });
  const state = useTerminalUiStateStore.getState().terminalUiStateByThreadKey;
  expect(selectThreadTerminalUiState(state, threadRef).terminalIds).toEqual(["default"]);
  expect(selectThreadTerminalUiState(state, remoteRef).terminalIds).toEqual(["setup-install"]);
});

it("restores a maximized panel that hides the drawer terminal it reveals", () => {
  const panels = useRightPanelStore.getState();
  panels.open(threadRef, "diff");
  panels.setMaximized(threadRef, true);

  revealThreadTerminal(threadRef, "drawer-terminal", { sheetLayout: false });

  expect(panelState()).toMatchObject({ isOpen: true, activeSurfaceId: "diff" });
  expect(panelState().maximized).toBeUndefined();
  expect(drawerState()).toMatchObject({ terminalOpen: true, activeTerminalId: "drawer-terminal" });
});

it("keeps the panel maximized when the terminal it reveals is in the panel", () => {
  const panels = useRightPanelStore.getState();
  panels.openTerminal(threadRef, "panel-terminal");
  panels.setMaximized(threadRef, true);

  revealThreadTerminal(threadRef, "panel-terminal", { sheetLayout: true });

  expect(panelState()).toMatchObject({ isOpen: true, maximized: true });
  expect(drawerState().terminalIds).toEqual([]);
});

it("closes a sheet panel that covers the drawer terminal it reveals", () => {
  useRightPanelStore.getState().open(threadRef, "diff");

  revealThreadTerminal(threadRef, "drawer-terminal", { sheetLayout: true });

  expect(panelState().isOpen).toBe(false);
  expect(drawerState()).toMatchObject({ terminalOpen: true, activeTerminalId: "drawer-terminal" });
});

it("leaves alone a panel drawn in its own window", () => {
  const panels = useRightPanelStore.getState();
  panels.open(threadRef, "diff");
  panels.setMaximized(threadRef, true);
  const stored = panelState();
  usePopoutStore.getState().setOpen("right-panel", true);

  revealThreadTerminal(threadRef, "drawer-terminal", { sheetLayout: true });

  expect(panelState()).toBe(stored);
  expect(drawerState()).toMatchObject({ terminalOpen: true, activeTerminalId: "drawer-terminal" });

  usePopoutStore.getState().setPinnedRef("right-panel", remoteRef);
  revealThreadTerminal(threadRef, "drawer-terminal", { sheetLayout: true });

  expect(panelState().isOpen).toBe(false);
});

it("leaves the panel alone when the drawer is drawn in its own window", () => {
  const panels = useRightPanelStore.getState();
  panels.open(threadRef, "diff");
  panels.setMaximized(threadRef, true);
  const stored = panelState();
  usePopoutStore.getState().setOpen("terminal-drawer", true);

  revealThreadTerminal(threadRef, "drawer-terminal", { sheetLayout: false });

  expect(panelState()).toBe(stored);
  expect(drawerState()).toMatchObject({ terminalOpen: true, activeTerminalId: "drawer-terminal" });

  usePopoutStore.getState().setPinnedRef("terminal-drawer", remoteRef);
  revealThreadTerminal(threadRef, "drawer-terminal", { sheetLayout: false });

  expect(panelState().maximized).toBeUndefined();
});

import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";

vi.mock("~/env", () => ({
  isElectron: true,
}));

import { selectThreadRightPanelState, useRightPanelStore } from "../rightPanelStore";
import { usePopoutStore } from "../popout/popoutStore";
import { selectThreadTerminalUiState, useTerminalUiStateStore } from "../terminalUiStateStore";
import { cycleThreadTerminal } from "./cycleThreadTerminal";
import { registerTerminalFocusTarget } from "./terminalFocus";

function setup() {
  useTerminalUiStateStore.setState({
    terminalUiStateByThreadKey: {},
    suppressedTerminalIdsByThreadKey: {},
    serverObservationsByThreadKey: {},
  });
  useRightPanelStore.setState({ byThreadKey: {} });
  return scopeThreadRef(EnvironmentId.make("local"), ThreadId.make("cycle"));
}

it("cycles drawer tabs and split panes in display order, wraps both ways, and focuses the target", () => {
  const ref = setup();
  const drawer = useTerminalUiStateStore.getState();
  drawer.newTerminal(ref, "a");
  drawer.newTerminal(ref, "b");
  drawer.setActiveTerminal(ref, "a");
  drawer.splitTerminal(ref, "c");
  drawer.newTerminal(ref, "z");
  drawer.reconcileTerminalIds(ref, ["z", "c", "b", "a"]);
  let focused: string | null = null;
  const unregister = ["a", "c", "b", "z"].map((terminalId) =>
    registerTerminalFocusTarget({
      threadRef: ref,
      terminalId,
      focus: () => {
        focused = terminalId;
        return true;
      },
    }),
  );
  try {
    drawer.setActiveTerminal(ref, "a");
    for (const expected of ["c", "b", "z", "a"]) {
      expect(cycleThreadTerminal(ref, "drawer", "next")).toBe(true);
      expect(
        selectThreadTerminalUiState(
          useTerminalUiStateStore.getState().terminalUiStateByThreadKey,
          ref,
        ).activeTerminalId,
      ).toBe(expected);
      expect(focused).toBe(expected);
    }
    cycleThreadTerminal(ref, "drawer", "previous");
    expect(focused).toBe("z");
    const remoteRef = scopeThreadRef(EnvironmentId.make("remote"), ref.threadId);
    expect(cycleThreadTerminal(remoteRef, "drawer", "next")).toBe(false);
    drawer.setTerminalOpen(ref, false);
    expect(cycleThreadTerminal(ref, "drawer", "next")).toBe(false);
  } finally {
    for (const dispose of unregister) dispose();
  }
});

it("cycles panel terminal surfaces and splits without changing the drawer", () => {
  const ref = setup();
  const drawer = useTerminalUiStateStore.getState();
  drawer.newTerminal(ref, "drawer");
  const panels = useRightPanelStore.getState();
  panels.openTerminal(ref, "a");
  const firstSurfaceId = selectThreadRightPanelState(
    useRightPanelStore.getState().byThreadKey,
    ref,
  ).activeSurfaceId!;
  panels.splitTerminal(ref, firstSurfaceId, "b");
  panels.openFile(ref, "notes.md");
  expect(cycleThreadTerminal(ref, "right-panel", "next")).toBe(false);
  panels.openTerminal(ref, "c");
  for (const [direction, expected] of [
    ["next", "a"],
    ["previous", "c"],
    ["previous", "b"],
  ] as const) {
    expect(cycleThreadTerminal(ref, "right-panel", direction)).toBe(true);
    const state = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, ref);
    const active = state.surfaces.find((surface) => surface.id === state.activeSurfaceId);
    expect(active).toMatchObject({ kind: "terminal", activeTerminalId: expected });
  }
  expect(
    selectThreadTerminalUiState(useTerminalUiStateStore.getState().terminalUiStateByThreadKey, ref)
      .activeTerminalId,
  ).toBe("drawer");
  panels.close(ref);
  expect(cycleThreadTerminal(ref, "right-panel", "next")).toBe(false);
});

it("cycles popped-out drawer and right-panel terminals even when inline state is closed (E5)", () => {
  const ref = setup();
  const drawer = useTerminalUiStateStore.getState();
  drawer.newTerminal(ref, "d1");
  drawer.newTerminal(ref, "d2");
  drawer.setTerminalOpen(ref, false);

  const panels = useRightPanelStore.getState();
  panels.openTerminal(ref, "p1");
  panels.openTerminal(ref, "p2");
  panels.close(ref);

  usePopoutStore.getState().setActiveContext("terminal-drawer", ref);
  usePopoutStore.getState().setOpen("terminal-drawer", true);
  usePopoutStore.getState().setActiveContext("right-panel", ref);
  usePopoutStore.getState().setOpen("right-panel", true);

  try {
    expect(cycleThreadTerminal(ref, "drawer", "next")).toBe(true);
    expect(
      selectThreadTerminalUiState(
        useTerminalUiStateStore.getState().terminalUiStateByThreadKey,
        ref,
      ).activeTerminalId,
    ).toBe("d1");

    expect(cycleThreadTerminal(ref, "right-panel", "next")).toBe(true);
    const panelState = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, ref);
    const active = panelState.surfaces.find((s) => s.id === panelState.activeSurfaceId);
    expect(active).toMatchObject({ kind: "terminal", activeTerminalId: "p1" });
  } finally {
    usePopoutStore.getState().setOpen("terminal-drawer", false);
    usePopoutStore.getState().setOpen("right-panel", false);
  }
});

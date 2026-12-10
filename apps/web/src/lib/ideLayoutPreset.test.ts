import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  AuthTerminalOperateScope,
  EnvironmentId,
  ThreadId,
  type AuthEnvironmentScope,
} from "@t3tools/contracts";
import { describe, expect, it, vi } from "vite-plus/test";

const scopeState = vi.hoisted(() => ({
  granted: new Set<string>(),
}));

vi.mock(
  import("../state/session"),
  () =>
    ({
      readEnvironmentScope: (_environmentId: EnvironmentId, scope: AuthEnvironmentScope) =>
        scopeState.granted.has(scope),
    }) as never,
);

import { selectThreadRightPanelState, useRightPanelStore } from "../rightPanelStore";
import { selectThreadTerminalUiState, useTerminalUiStateStore } from "../terminalUiStateStore";
import { applyIdeLayout, restoreChatLayout } from "./ideLayoutPreset";

function setup(scopes: ReadonlyArray<AuthEnvironmentScope> = []) {
  scopeState.granted = new Set(scopes);
  useRightPanelStore.setState({
    byThreadKey: {},
    threadPanelVisibilityByThreadKey: {},
    userActionRevisionByThreadKey: {},
    closeRevisionByThreadKey: {},
    terminalObservationsByThreadKey: {},
  });
  useTerminalUiStateStore.setState({
    terminalUiStateByThreadKey: {},
    suppressedTerminalIdsByThreadKey: {},
    serverObservationsByThreadKey: {},
  });
  return scopeThreadRef(EnvironmentId.make("local"), ThreadId.make("ide-preset"));
}

describe("ideLayoutPreset", () => {
  it("opens the right panel on files, unmaximizes, and opens the terminal drawer when terminal operate scope is granted", () => {
    const ref = setup([AuthTerminalOperateScope]);
    const rightPanel = useRightPanelStore.getState();
    rightPanel.open(ref, "diff");
    rightPanel.setMaximized(ref, true);

    applyIdeLayout(ref);

    const panelState = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, ref);
    expect(panelState.isOpen).toBe(true);
    expect(panelState.maximized).toBeUndefined();
    expect(panelState.activeSurfaceId).toBe("files");
    expect(panelState.surfaces.map((surface) => surface.id)).toEqual(["diff", "files"]);

    const terminalState = selectThreadTerminalUiState(
      useTerminalUiStateStore.getState().terminalUiStateByThreadKey,
      ref,
    );
    expect(terminalState.terminalOpen).toBe(true);
  });

  it("opens files without opening the terminal drawer when terminal operate scope is absent", () => {
    const ref = setup();

    applyIdeLayout(ref);

    const panelState = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, ref);
    expect(panelState.isOpen).toBe(true);
    expect(panelState.activeSurfaceId).toBe("files");

    const terminalState = selectThreadTerminalUiState(
      useTerminalUiStateStore.getState().terminalUiStateByThreadKey,
      ref,
    );
    expect(terminalState.terminalOpen).toBe(false);
  });

  it("restores chat layout by closing the right panel and terminal drawer while preserving tabs", () => {
    const ref = setup([AuthTerminalOperateScope]);
    applyIdeLayout(ref);
    useRightPanelStore.getState().setMaximized(ref, true);

    restoreChatLayout(ref);

    const panelState = selectThreadRightPanelState(useRightPanelStore.getState().byThreadKey, ref);
    expect(panelState.isOpen).toBe(false);
    expect(panelState.maximized).toBeUndefined();
    expect(panelState.surfaces.map((surface) => surface.id)).toEqual(["files"]);

    const terminalState = selectThreadTerminalUiState(
      useTerminalUiStateStore.getState().terminalUiStateByThreadKey,
      ref,
    );
    expect(terminalState.terminalOpen).toBe(false);
  });
});

import type { DesktopNotchIslandState, DesktopQuickChatState } from "@t3tools/contracts/ipc";
import { create } from "zustand";

export const useDesktopTools = create<{
  island?: typeof DesktopNotchIslandState.Type;
  quick?: typeof DesktopQuickChatState.Type;
  awake?: boolean;
  failed: boolean;
}>(() => ({ failed: false }));

export function loadDesktopTools() {
  const bridge = window.desktopBridge;
  const failed = () => useDesktopTools.setState({ failed: true });
  void bridge?.notchIsland
    ?.getState()
    .then((island) => useDesktopTools.setState({ island }), failed);
  void bridge?.keepAwake?.getEnabled().then((awake) => useDesktopTools.setState({ awake }), failed);
  void bridge?.quickChat?.getState().then((quick) => useDesktopTools.setState({ quick }), failed);
}

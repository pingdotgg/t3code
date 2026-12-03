import type { DesktopBridge } from "@t3tools/contracts";
import type { IpcRenderer, IpcRendererEvent } from "electron";

// Defined here rather than beside the handlers so the preload bundle never pulls in the main-process service graph.
export const SSH_LINK_ROUTES_GET_STATE_CHANNEL = "desktop:ssh-link-routes-get-state";
export const SSH_LINK_ROUTES_SET_ENABLED_CHANNEL = "desktop:ssh-link-routes-set-enabled";
export const SSH_LINK_ROUTES_STATE_CHANNEL = "desktop:ssh-link-routes-state";

export const makeSshLinkRoutesBridge = (
  ipcRenderer: Pick<IpcRenderer, "invoke" | "on" | "removeListener">,
): NonNullable<DesktopBridge["sshLinkRoutes"]> => ({
  getState: () => ipcRenderer.invoke(SSH_LINK_ROUTES_GET_STATE_CHANNEL),
  setEnabled: (enabled) => ipcRenderer.invoke(SSH_LINK_ROUTES_SET_ENABLED_CHANNEL, enabled),
  onState: (listener) => {
    // The sandboxed preload can only require "electron", so the renderer validates the payload.
    const wrappedListener = (_event: IpcRendererEvent, state: unknown) => listener(state);
    ipcRenderer.on(SSH_LINK_ROUTES_STATE_CHANNEL, wrappedListener);
    return () => {
      ipcRenderer.removeListener(SSH_LINK_ROUTES_STATE_CHANNEL, wrappedListener);
    };
  },
});

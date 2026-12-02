// @effect-diagnostics globalConsole:off -- The preload runs outside the Effect runtime; a console warning is how a contract mismatch reaches the renderer console.
import type { DesktopBridge } from "@t3tools/contracts";
import { SshLinkRoutesState } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import type { IpcRenderer, IpcRendererEvent } from "electron";

// Defined here rather than beside the handlers so the preload bundle never pulls in the main-process service graph.
export const SSH_LINK_ROUTES_GET_STATE_CHANNEL = "desktop:ssh-link-routes-get-state";
export const SSH_LINK_ROUTES_SET_ENABLED_CHANNEL = "desktop:ssh-link-routes-set-enabled";
export const SSH_LINK_ROUTES_STATE_CHANNEL = "desktop:ssh-link-routes-state";

const isRoutesState = Schema.is(SshLinkRoutesState);

export const makeSshLinkRoutesBridge = (
  ipcRenderer: Pick<IpcRenderer, "invoke" | "on" | "removeListener">,
): NonNullable<DesktopBridge["sshLinkRoutes"]> => {
  let warnedInvalidPayload = false;
  return {
    getState: () => ipcRenderer.invoke(SSH_LINK_ROUTES_GET_STATE_CHANNEL),
    setEnabled: (enabled) => ipcRenderer.invoke(SSH_LINK_ROUTES_SET_ENABLED_CHANNEL, enabled),
    onState: (listener) => {
      const wrappedListener = (_event: IpcRendererEvent, state: unknown) => {
        if (isRoutesState(state)) {
          listener(state);
          return;
        }
        if (warnedInvalidPayload) return;
        warnedInvalidPayload = true;
        console.warn(`Dropped an invalid payload on ${SSH_LINK_ROUTES_STATE_CHANNEL}.`);
      };
      ipcRenderer.on(SSH_LINK_ROUTES_STATE_CHANNEL, wrappedListener);
      return () => {
        ipcRenderer.removeListener(SSH_LINK_ROUTES_STATE_CHANNEL, wrappedListener);
      };
    },
  };
};

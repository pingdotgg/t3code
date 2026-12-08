import { contextBridge, ipcRenderer } from "electron";

import {
  NOTCH_PAGE_ACTION_CHANNEL,
  NOTCH_PAGE_SIZE_CHANNEL,
  NOTCH_PAGE_STATE_CHANNEL,
} from "./ipc/channels.ts";

contextBridge.exposeInMainWorld("notch", {
  onState: (listener: (state: unknown) => void) => {
    const wrappedListener = (_event: Electron.IpcRendererEvent, state: unknown) => listener(state);
    ipcRenderer.on(NOTCH_PAGE_STATE_CHANNEL, wrappedListener);
    return () => ipcRenderer.removeListener(NOTCH_PAGE_STATE_CHANNEL, wrappedListener);
  },
  act: (action: unknown) => ipcRenderer.send(NOTCH_PAGE_ACTION_CHANNEL, action),
  resize: (size: unknown) => ipcRenderer.send(NOTCH_PAGE_SIZE_CHANNEL, size),
});

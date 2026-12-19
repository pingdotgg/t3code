import { contextBridge } from "electron";

import { installMailDrop } from "./mailDrop.ts";

// The opener renders the chat. Only trusted drag events belong to the child window.
contextBridge.exposeInMainWorld("desktopBridge", { takeDroppedMail: installMailDrop() });

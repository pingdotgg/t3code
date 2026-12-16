import { contextBridge } from "electron";

import { installChromeObject } from "./preview/ChromeObject.ts";

// Registered on each preview session, so a tab and the popups it opens both get it.
contextBridge.executeInMainWorld({ func: installChromeObject });

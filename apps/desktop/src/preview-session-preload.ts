import { contextBridge } from "electron";

import { installChromeObject } from "./preview/ChromeObject.ts";
import { installPasskeyGuard } from "./preview/PasskeyGuard.ts";

// Registered on each preview session, so a tab and the popups it opens both get these. Each runs
// from its own source text in the page, so they cannot call each other.
contextBridge.executeInMainWorld({ func: installChromeObject });
contextBridge.executeInMainWorld({ func: installPasskeyGuard });

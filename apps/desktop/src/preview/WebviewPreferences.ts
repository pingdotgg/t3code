import { PASSKEY_BRIDGE_ARGUMENT, PRIMARY_PASTE_DISABLED_ARGUMENT } from "./GuestProtocol.ts";

/** The picker preload runs in its own JavaScript world; PageWorld.ts holds what must run in the page's. */
export const PREVIEW_WEBVIEW_PREFERENCES =
  "contextIsolation=true,sandbox=true,nodeIntegration=false";

export const hardenPreviewWebviewPreferences = (
  webPreferences: Electron.WebPreferences,
  preloadPath: string,
  passkeyBridgeEnabled: boolean,
  primaryPasteEnabled: boolean,
): void => {
  // The guest always runs the app's own preload, whatever the element asked for.
  webPreferences.preload = preloadPath;
  webPreferences.sandbox = true;
  webPreferences.nodeIntegration = false;
  webPreferences.nodeIntegrationInSubFrames = false;
  webPreferences.contextIsolation = true;
  webPreferences.disableHtmlFullscreenWindowResize = true;
  // Default mode keys zoom by host across the partition and resets it to app zoom on every
  // cross-document commit; isolated keeps each tab's zoom on its own frame across navigations.
  webPreferences.zoomMode = "isolated";
  if (passkeyBridgeEnabled) {
    webPreferences.additionalArguments = [
      ...(webPreferences.additionalArguments ?? []),
      PASSKEY_BRIDGE_ARGUMENT,
    ];
  }
  if (!primaryPasteEnabled) {
    webPreferences.additionalArguments = [
      ...(webPreferences.additionalArguments ?? []),
      PRIMARY_PASTE_DISABLED_ARGUMENT,
    ];
  }
};

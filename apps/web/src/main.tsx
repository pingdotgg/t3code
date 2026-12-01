import React from "react";
import ReactDOM from "react-dom/client";

import "@fontsource-variable/inter";
import "./index.css";

import { trackKeyboardLayout } from "./keyboardLayout";
import { ManagedRelayAuthProvider } from "./cloud/managedAuth";
import { startCloudAuth } from "./cloud/oidcAuth";
import { startAppServices } from "./appInit";
import { AppRoot } from "./AppRoot";
import { whenLocaleReady } from "./i18n/runtime";
import { chunkLoadState } from "./lib/chunkReloadGuard";

const stopTrackingKeyboardLayout = trackKeyboardLayout();
import.meta.hot?.dispose(stopTrackingKeyboardLayout);

export const startup = (async () => {
  const query = new URLSearchParams(window.location.search);
  // Restore the pre-login route before the router reads its initial location.
  if (query.has("state") && (query.has("code") || query.has("error"))) await startCloudAuth();
  const router = startAppServices();
  // Chained so settings have usually hydrated; English resolves without a chunk load.
  await router.load().then(whenLocaleReady);
  // Route chunk failures resolve router.load() and surface later through the error boundary.
  if (chunkLoadState.reloadScheduled) return;
  ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
    <React.StrictMode>
      <ManagedRelayAuthProvider>
        <AppRoot router={router} />
      </ManagedRelayAuthProvider>
    </React.StrictMode>,
  );
})().catch((error: unknown) => {
  if (chunkLoadState.reloadScheduled) return;
  throw error;
});

import "./browserPolyfills";
import "./i18n/initializeI18n";
import React from "react";
import ReactDOM from "react-dom/client";

import "@fontsource-variable/inter";
import "./index.css";

import { configureHostedAppUrl } from "@t3tools/shared/connectAuth";
import { trackKeyboardLayout } from "@t3tools/shared/keyboardLayout";
import { hasCloudPublicConfig } from "./cloud/publicConfig";
import { isElectron } from "./env";
import { configuredHostedAppUrl } from "./hostedPairing";
import { startAppServices } from "./appInit";
import { AppRoot } from "./AppRoot";
import { preloadConnectOnboardingDialog } from "./components/cloud/ConnectOnboardingDialogHost";
import { whenLocaleReady } from "./i18n/runtime";
import { chunkLoadState } from "./lib/chunkReloadGuard";

configureHostedAppUrl(configuredHostedAppUrl());

const stopTrackingKeyboardLayout = trackKeyboardLayout();
import.meta.hot?.dispose(stopTrackingKeyboardLayout);

const router = startAppServices();

const app = <AppRoot router={router} />;

// Split out so an app without a cloud never downloads it.
const cloudEnabled = hasCloudPublicConfig();
const managedAuthModule = cloudEnabled ? import("./cloud/managedAuth") : null;

const initialRouteLoad = router.load();
if (isElectron) {
  // Preload the /_chat route chunk while Electron's root auth check waits on the local server.
  const chatRoute = router.routesById["/_chat"];
  const { matchedRoutes } = router.getMatchedRoutes(router.state.location.pathname);
  if (matchedRoutes.includes(chatRoute)) {
    void router.loadRouteChunk(chatRoute)?.catch(() => undefined);
  }
}

export const startup = Promise.all([
  managedAuthModule?.then((module) => module.ManagedRelayAuthProvider) ?? null,
  cloudEnabled ? preloadConnectOnboardingDialog().catch(() => undefined) : null,
  // Chained so settings have usually hydrated; English resolves without a chunk load.
  initialRouteLoad.then(whenLocaleReady),
])
  .then(([ManagedRelayAuthProvider]) => {
    // Route chunk failures resolve router.load() and surface later through the error boundary.
    if (chunkLoadState.reloadScheduled) return;
    ReactDOM.createRoot(document.getElementById("root") as HTMLElement).render(
      <React.StrictMode>
        {ManagedRelayAuthProvider ? (
          <ManagedRelayAuthProvider>{app}</ManagedRelayAuthProvider>
        ) : (
          app
        )}
      </React.StrictMode>,
    );
  })
  .catch((error: unknown) => {
    if (chunkLoadState.reloadScheduled) return;
    throw error;
  });

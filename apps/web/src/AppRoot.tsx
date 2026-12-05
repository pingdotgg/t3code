import { RouterProvider } from "@tanstack/react-router";

import { ElectronBrowserHost } from "./browser/ElectronBrowserHost";
import { WrapperSignInGate } from "./components/auth/WrapperSignInGate";
import { QuitHoldOverlay } from "./components/QuitHoldOverlay";
import { I18nProvider } from "./i18n/I18nProvider";
import { AppAtomRegistryProvider } from "./rpc/atomRegistry";
import type { AppRouter } from "./router";

// Keep webviews outside the router but inside its atom registry so route changes preserve them.
export function AppRoot({ router }: { readonly router: AppRouter }) {
  return (
    <I18nProvider>
      <WrapperSignInGate>
        <AppAtomRegistryProvider>
          <RouterProvider router={router} />
          <ElectronBrowserHost />
        </AppAtomRegistryProvider>
      </WrapperSignInGate>
      <QuitHoldOverlay />
    </I18nProvider>
  );
}

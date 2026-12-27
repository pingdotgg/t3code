import { RouterProvider } from "@tanstack/react-router";
import { isElectron } from "./env";
import { startDesktopUpdateLaunchNotice } from "./components/sidebar/updateEverythingRun";
import { useGT, useMessages } from "gt-react";
import { useEffect, useState } from "react";

import { startBackgroundThreadAnnouncements } from "./components/BackgroundThreadAnnouncer";
import { startHostFreezeToasts } from "./components/HostFreezeToastCoordinator";
import { startLegacyThreadMigrationToast } from "./components/LegacyThreadMigrationToast";
import { startPermissionUpdateNotices } from "./components/PermissionUpdateNotice";
import { startGuideRunNotifications } from "./components/pullRequest/guide/PullRequestGuideRunCoordinator";
import { installChatRouteCommands } from "./shortcuts/chatRouteCommands";
import { installCommandPaletteCommands } from "./shortcuts/commandPaletteCommands";
import { useStableCallback } from "./hooks/useStableCallback";
import { appAtomRegistry } from "./rpc/atomRegistry";

import { ElectronBrowserHost } from "./browser/ElectronBrowserHost";
import { QuitHoldOverlay } from "./components/QuitHoldOverlay";
import { StudioAutomationHosts } from "./components/studio/StudioAutomationHosts";
import { StudioKeepAliveLayer } from "./components/studio/StudioKeepAlive";
import { Alert, AlertTitle } from "./components/ui/alert";
import { Kbd } from "./components/ui/kbd";
import { isMacPlatform } from "./lib/utils";
import { I18nProvider } from "./i18n/I18nProvider";
import { AppAtomRegistryProvider } from "./rpc/atomRegistry";
import type { AppRouter } from "./router";

function AppNotifications({ router }: { readonly router: AppRouter }) {
  const m = useStableCallback(useMessages());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Keep notification history and shortcut registrations across language changes.
  useEffect(() => {
    const stop = [
      installChatRouteCommands(router, m),
      installCommandPaletteCommands(router, { messages: m }),
      startBackgroundThreadAnnouncements(appAtomRegistry, router, m),
      startHostFreezeToasts(m),
      startLegacyThreadMigrationToast(m),
      startPermissionUpdateNotices(router, m),
      startGuideRunNotifications(appAtomRegistry, router, m),
    ];
    if (isElectron) stop.push(startDesktopUpdateLaunchNotice(m));
    return () => {
      for (const unsubscribe of stop) unsubscribe();
    };
  }, [router, m]);
  return null;
}

function FullscreenExitHint() {
  const gt = useGT();
  const [visible, setVisible] = useState(false);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Listen for native window fullscreen transitions.
  useEffect(() => {
    let timer: number | undefined;
    const onGuestExit = () => onFullscreenChange(true);
    const reset = () => {
      window.clearTimeout(timer);
      document.removeEventListener("fullscreenchange", onGuestExit);
    };
    const onFullscreenChange = (fullscreen: boolean) => {
      reset();
      if (fullscreen && document.fullscreenElement?.tagName === "WEBVIEW") {
        document.addEventListener("fullscreenchange", onGuestExit);
      }
      const show = fullscreen && !document.fullscreenElement;
      setVisible(show);
      if (show) timer = window.setTimeout(() => setVisible(false), 3000);
    };
    const bridge = window.desktopBridge;
    const unsubscribe = bridge?.onWindowFullscreenStateChange?.(onFullscreenChange);
    if (bridge?.getWindowFullscreenState?.()) onFullscreenChange(true);
    return () => {
      reset();
      unsubscribe?.();
    };
  }, []);

  if (!visible) return null;
  return (
    <div
      popover="manual"
      ref={(hint) => hint?.showPopover()}
      className="pointer-events-none fixed inset-x-0 top-16 bottom-auto mx-auto overflow-visible border-0 bg-transparent p-0"
    >
      <Alert role="status" surface="glass">
        <AlertTitle>
          {gt`Exit full screen`} <Kbd>F11</Kbd>
        </AlertTitle>
      </Alert>
    </div>
  );
}

// Keep webviews outside the router but inside its atom registry so route changes preserve them.
export function AppRoot({
  router,
  studioWindow = false,
}: {
  readonly router: AppRouter;
  /** The dedicated Studio window, whose main window already runs the app-wide hosts. */
  readonly studioWindow?: boolean;
}) {
  return (
    <I18nProvider>
      <AppAtomRegistryProvider>
        {studioWindow ? null : <AppNotifications router={router} />}
        <RouterProvider router={router} />
        {studioWindow ? null : <ElectronBrowserHost />}
        {/* A Studio window runs its own host for its one tab, from its route. */}
        {studioWindow ? null : <StudioAutomationHosts />}
        {studioWindow ? null : <StudioKeepAliveLayer />}
        <QuitHoldOverlay />
        {isElectron && !isMacPlatform(navigator.platform) ? <FullscreenExitHint /> : null}
      </AppAtomRegistryProvider>
    </I18nProvider>
  );
}

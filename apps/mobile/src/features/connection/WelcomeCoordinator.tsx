import { useEffect } from "react";

import { rootNavigationRef, whenRootNavigationReady } from "../../lib/rootNavigation";
import { useWorkspaceState } from "../../state/workspace";
import { hasCloudPublicConfig } from "../cloud/publicConfig";
import { launchOpensWelcome, settleWelcomeLaunch, welcomeLaunchPending } from "./welcomeLaunch";

/** Opens the Welcome screen at launch when this app has no environment yet. */
export function WelcomeCoordinator() {
  return hasCloudPublicConfig() ? <ConfiguredWelcomeCoordinator /> : null;
}

function ConfiguredWelcomeCoordinator() {
  const { state } = useWorkspaceState();
  const connectionsRead = !state.isLoadingConnections;
  const hasConnections = state.hasConnections;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens the Welcome route on the navigation container, which lives outside React, once the saved environments are read
  useEffect(() => {
    // One decision per app session: removing the last environment later must not open Welcome.
    if (!connectionsRead || !welcomeLaunchPending()) return;
    whenRootNavigationReady(() => {
      const routeNames = rootNavigationRef.getRootState()?.routes.map((route) => route.name) ?? [];
      if (launchOpensWelcome({ hasConnections, routeNames })) {
        rootNavigationRef.navigate("Welcome");
      }
      settleWelcomeLaunch();
    });
  }, [connectionsRead, hasConnections]);

  return null;
}

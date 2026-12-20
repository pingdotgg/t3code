import { createRouter, RouterHistory } from "@tanstack/react-router";

import { observeNavigationBlockers } from "./lib/navigationBlockers";
import { keepRecentChats, loadThreadRoute } from "./threadSwitch";
import { routeTree } from "./routeTree.gen";

export function getRouter(history: RouterHistory) {
  const router = createRouter({
    routeTree,
    history: observeNavigationBlockers(history),
    context: {},
    defaultPreload: "intent",
  });
  if (!keepRecentChats) return router;
  // History has accepted the navigation, including Back and Forward. Defer only
  // the router load so blockers still run before we expose the destination.
  const load = router.load;
  router.load = (options) =>
    options?.action
      ? loadThreadRoute(history.location.pathname, () => load(options))
      : load(options);
  return router;
}

export type AppRouter = ReturnType<typeof getRouter>;

declare module "@tanstack/react-router" {
  interface Register {
    router: AppRouter;
  }
}

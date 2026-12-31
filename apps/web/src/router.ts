import { createRouter, RouterHistory } from "@tanstack/react-router";

import { isGuestPage } from "./guestPage";
import { observeNavigationBlockers } from "./lib/navigationBlockers";
import { routeTree } from "./routeTree.gen";

export function getRouter(history: RouterHistory) {
  return createRouter({
    routeTree,
    history: observeNavigationBlockers(history),
    context: {},
    // A guest has no session, so a preloaded app page and /pair would redirect to each other forever.
    defaultPreload: isGuestPage() ? false : "intent",
  });
}

export type AppRouter = ReturnType<typeof getRouter>;

declare module "@tanstack/react-router" {
  interface Register {
    router: AppRouter;
  }
}

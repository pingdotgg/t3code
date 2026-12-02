import { createRouter, RouterHistory } from "@tanstack/react-router";

<<<<<<< origin/main
import { isWhiteboardBuild, WHITEBOARD_ROUTER_BASEPATH } from "./fork/whiteboard/build";
=======
import { observeNavigationBlockers } from "./lib/navigationBlockers";
>>>>>>> upstream/main
import { routeTree } from "./routeTree.gen";

export function getRouter(history: RouterHistory) {
  return createRouter({
    routeTree,
<<<<<<< origin/main
    history,
    ...(isWhiteboardBuild ? { basepath: WHITEBOARD_ROUTER_BASEPATH } : {}),
=======
    history: observeNavigationBlockers(history),
>>>>>>> upstream/main
    context: {},
    defaultPreload: "intent",
  });
}

export type AppRouter = ReturnType<typeof getRouter>;

declare module "@tanstack/react-router" {
  interface Register {
    router: AppRouter;
  }
}

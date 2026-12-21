import { createFileRoute, useRouter } from "@tanstack/react-router";
import { useLayoutEffect } from "react";

// A copied thread link. On the hosted app its chooser shows first; this opens the thread after it.
// Use history.replace so TanStack Router neither reserializes raw search values nor drops the hash.
export const Route = createFileRoute("/threads/$environmentId/$threadId")({
  component: function ThreadLinkRedirect() {
    const router = useRouter();
    const params = Route.useParams();

    // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- replaces the router history entry on mount to preserve raw search and hash verbatim
    useLayoutEffect(() => {
      const entry = router.history.location;
      if (entry.state.__TSR_key !== router.state.location.state.__TSR_key) return;
      const matched = router.getMatchedRoutes(router.state.location.pathname);
      if (
        matched.foundRoute?.id !== Route.id ||
        matched.routeParams.environmentId !== params.environmentId ||
        matched.routeParams.threadId !== params.threadId
      ) {
        return;
      }
      const pathname = router.buildLocation({
        to: "/$environmentId/$threadId",
        params,
      }).publicHref;
      const href = `${pathname}${entry.search}${entry.hash}`;
      if (entry.href === href) return;
      router.history.replace(href, entry.state);
      if (!router.history.subscribers.size) void router.load();
    }, [router, params]);

    return null;
  },
});

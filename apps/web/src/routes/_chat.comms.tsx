import { createFileRoute, redirect } from "@tanstack/react-router";

import { messagingPathForLegacyCommsPath } from "../components/comms/comms.logic";

/** Comms is now Ping; old bookmarks keep their section and conversation. */
export const Route = createFileRoute("/_chat/comms")({
  validateSearch: (search: Record<string, unknown>): { c?: string } =>
    typeof search.c === "string" ? { c: search.c } : {},
  beforeLoad: ({ location, search }) => {
    throw redirect({
      to: messagingPathForLegacyCommsPath(location.pathname),
      search,
      replace: true,
    });
  },
});

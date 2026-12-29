import { createFileRoute, redirect } from "@tanstack/react-router";

import { pingPathForLegacyMessagingPath } from "../components/comms/comms.logic";

/** Messaging is now Ping; old links keep their section and conversation. */
export const Route = createFileRoute("/_chat/messaging")({
  validateSearch: (search: Record<string, unknown>): { c?: string; m?: string } =>
    typeof search.c === "string"
      ? {
          c: search.c,
          ...(typeof search.m === "string" && /^[a-f0-9]{64}$/.test(search.m)
            ? { m: search.m }
            : {}),
        }
      : {},
  beforeLoad: ({ location, search }) => {
    throw redirect({
      to: pingPathForLegacyMessagingPath(location.pathname),
      search,
      replace: true,
    });
  },
});

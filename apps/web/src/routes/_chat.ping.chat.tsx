import { createFileRoute } from "@tanstack/react-router";

import { CommsChatTab } from "../components/comms/CommsTabs";

export const Route = createFileRoute("/_chat/ping/chat")({
  validateSearch: (search: Record<string, unknown>): { c?: string; m?: string } =>
    typeof search.c === "string"
      ? {
          c: search.c,
          ...(typeof search.m === "string" && /^[a-f0-9]{64}$/.test(search.m)
            ? { m: search.m }
            : {}),
        }
      : {},
  component: CommsChatTab,
});

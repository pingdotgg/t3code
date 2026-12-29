import { createFileRoute, redirect } from "@tanstack/react-router";

/** Team Relay chat moved to Ping; old links keep their conversation. */
export const Route = createFileRoute("/_chat/team-relay")({
  validateSearch: (search: Record<string, unknown>): { c?: string } =>
    typeof search.c === "string" ? { c: search.c } : {},
  beforeLoad: ({ search }) => {
    throw redirect({ to: "/ping/chat", search, replace: true });
  },
});

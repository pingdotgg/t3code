import { createFileRoute, redirect } from "@tanstack/react-router";

export const Route = createFileRoute("/_chat/ping/")({
  beforeLoad: () => {
    throw redirect({ to: "/ping/chat", replace: true });
  },
});

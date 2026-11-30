import { createFileRoute, redirect } from "@tanstack/react-router";

// Numbers left the app; its old addresses, a number's too, open Kin's home.
export const Route = createFileRoute("/_chat/kin/$environmentId/$orgId/numbers")({
  beforeLoad: () => {
    throw redirect({ to: "/kin", replace: true });
  },
});

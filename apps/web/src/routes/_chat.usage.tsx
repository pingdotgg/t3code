import { createFileRoute, useLocation } from "@tanstack/react-router";

import { UsagePage } from "../components/usage/UsagePage";

export const Route = createFileRoute("/_chat/usage")({
  component: UsageRoute,
});

function UsageRoute() {
  // A picker in a pop-out can target the already-open page, even the same limit twice.
  const selection = useLocation({
    select: (location) => location.state.usageLimitTarget?.selection,
  });
  return <UsagePage key={selection} />;
}

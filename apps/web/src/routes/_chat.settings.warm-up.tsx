import { createFileRoute } from "@tanstack/react-router";

import { WarmUpPoolPanel } from "../components/warmUp/WarmUpPoolPanel";

function WarmUpSettingsRoute() {
  return <WarmUpPoolPanel variant="full" />;
}

export const Route = createFileRoute("/_chat/settings/warm-up")({
  component: WarmUpSettingsRoute,
});

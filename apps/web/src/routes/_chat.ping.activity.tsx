import { createFileRoute } from "@tanstack/react-router";
import { PingActivityPage } from "../components/teamRelay/ping/PingActivity";

export const Route = createFileRoute("/_chat/ping/activity")({
  component: () => <PingActivityPage view="activity" />,
});

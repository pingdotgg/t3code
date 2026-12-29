import { createFileRoute } from "@tanstack/react-router";

import { CommsComplianceTab } from "../components/comms/CommsTabs";

export const Route = createFileRoute("/_chat/ping/compliance")({
  component: CommsComplianceTab,
});

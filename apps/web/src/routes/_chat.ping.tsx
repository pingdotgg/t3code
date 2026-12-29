import { createFileRoute } from "@tanstack/react-router";

import { CommsLayout } from "../components/comms/CommsPage";

export const Route = createFileRoute("/_chat/ping")({
  component: CommsLayout,
});

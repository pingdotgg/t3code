import { createFileRoute } from "@tanstack/react-router";

import { CommsPeopleTab } from "../components/comms/CommsTabs";

export const Route = createFileRoute("/_chat/ping/people")({
  component: CommsPeopleTab,
});

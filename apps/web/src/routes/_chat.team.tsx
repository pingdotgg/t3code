import { createFileRoute } from "@tanstack/react-router";

import { MissionControlPage } from "../components/team/MissionControlPage";

export const Route = createFileRoute("/_chat/team")({
  component: MissionControlPage,
});

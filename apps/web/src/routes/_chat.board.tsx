import { createFileRoute } from "@tanstack/react-router";

import { FleetBoardPage } from "../components/fleetBoard/FleetBoardPage";

export const Route = createFileRoute("/_chat/board")({
  component: FleetBoardPage,
});

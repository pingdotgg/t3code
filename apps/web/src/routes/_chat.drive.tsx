import { createFileRoute } from "@tanstack/react-router";

import { DrivePage } from "../components/capy/drive/DrivePage";
import { driveSearchFromUrl } from "../components/capy/drive/driveSearch";

export const Route = createFileRoute("/_chat/drive")({
  validateSearch: driveSearchFromUrl,
  component: DrivePage,
});

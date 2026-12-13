import { createFileRoute } from "@tanstack/react-router";

import { DriveScopePage } from "../components/capy/drive/DriveScopePage";
import { driveScopeSearchFromUrl } from "../components/capy/drive/driveSearch";

export const Route = createFileRoute("/_chat/drive_/$environment/$scope")({
  validateSearch: driveScopeSearchFromUrl,
  component: DriveScopePage,
});

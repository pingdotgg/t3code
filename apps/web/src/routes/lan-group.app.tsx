import { createFileRoute } from "@tanstack/react-router";

import { LanGroupBrowserAppPage } from "../lanGroup/shell/LanGroupBrowserPages";

export const Route = createFileRoute("/lan-group/app")({
  component: LanGroupBrowserAppPage,
});

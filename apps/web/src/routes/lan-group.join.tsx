import { createFileRoute } from "@tanstack/react-router";

import { LanGroupBrowserJoinPage } from "../lanGroup/shell/LanGroupBrowserPages";

export const Route = createFileRoute("/lan-group/join")({
  component: LanGroupBrowserJoinPage,
});

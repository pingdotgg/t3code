import type { LanGroupId } from "@t3tools/contracts";
import { createFileRoute } from "@tanstack/react-router";

import { LanGroupPage } from "../lanGroup/shell/LanGroupPage";

function LanGroupRoute() {
  const { groupId } = Route.useParams();
  return <LanGroupPage groupId={groupId as LanGroupId} />;
}

export const Route = createFileRoute("/_chat/lan-group/$groupId")({
  component: LanGroupRoute,
});

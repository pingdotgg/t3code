import { Link } from "@tanstack/react-router";
import { useGT } from "gt-react";

import { isElectron } from "~/env";
import { useForkBotsEnvironmentId } from "~/state/forkBots";
import { ForkBotsMap } from "./settings/ForkBotsMap";
import { Button } from "./ui/button";
import { SidebarInset } from "./ui/sidebar";
import { WorkspacePageHeader } from "./WorkspacePageHeader";

/** fork: bots. Full-viewport interactive map of the bot fleet and its declared handoff lanes. */
export function ForkBotsMapPage() {
  const gt = useGT();
  const environmentId = useForkBotsEnvironmentId(null);
  return (
    <SidebarInset className="relative h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        <WorkspacePageHeader electron={isElectron} className="border-b">
          <h1 className="min-w-0 flex-1 truncate text-sm font-medium">{gt`Bots map`}</h1>
          <Button size="xs" variant="outline" render={<Link to="/settings/bots" />}>
            {gt`Bot settings`}
          </Button>
        </WorkspacePageHeader>
        <ForkBotsMap environmentId={environmentId} fullHeight />
      </div>
    </SidebarInset>
  );
}

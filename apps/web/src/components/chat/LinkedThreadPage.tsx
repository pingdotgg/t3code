import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { Navigate } from "@tanstack/react-router";
import { useGT } from "gt-react";
import { SquareArrowDownLeftIcon } from "lucide-react";

import { isElectron } from "~/env";
import { isThreadWindow, returnThreadToMainWindow } from "~/lib/threadWindow";
import { linkedThreadSurface } from "../../linkedThreadSurface";
import { useEnvironment } from "../../state/environments";
import { useLinkedEnvironments } from "../../state/peerLinks";
import { buildThreadRouteParams } from "../../threadRoutes";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SidebarInset } from "../ui/sidebar";
import { WorkspaceBreadcrumb, WorkspaceBreadcrumbItem } from "../WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { LinkedThread } from "./LinkedThreadPane";

/**
 * A linked environment's thread on the main screen, read through `viaEnvironmentId`. Once this
 * client is connected to the thread's own environment, the thread opens there instead.
 */
export function LinkedThreadPage(props: {
  readonly viaEnvironmentId: EnvironmentId;
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  /** Pair with the thread's environment at once instead of waiting for "Connect to interact". */
  readonly autoConnect?: boolean;
}) {
  const { viaEnvironmentId, environmentId, threadId } = props;
  const gt = useGT();
  const own = useEnvironment(environmentId);
  const connected = own?.connection.phase === "connected";
  const linkedLabel = useLinkedEnvironments(connected ? null : viaEnvironmentId, environmentId).get(
    environmentId,
  );
  if (connected) {
    return (
      <Navigate
        to="/$environmentId/$threadId"
        params={buildThreadRouteParams(scopeThreadRef(environmentId, threadId))}
        replace
      />
    );
  }
  const surface = linkedThreadSurface({
    viaEnvironmentId,
    environmentId,
    threadId,
    label: own?.label ?? linkedLabel ?? gt`a linked environment`,
    title: null,
  });
  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <LinkedThread
        key={surface.id}
        panelRef={null}
        surface={surface}
        visible
        autoConnect={props.autoConnect === true}
        renderHeader={(title) => (
          <WorkspacePageHeader electron={isElectron} className="relative bg-background">
            <div className="flex min-w-0 flex-1 items-center gap-2">
              <WorkspaceBreadcrumb ariaLabel={gt`Thread breadcrumb`} className="min-w-0 flex-1">
                <WorkspaceBreadcrumbItem current>
                  <h1 className="truncate">{title}</h1>
                </WorkspaceBreadcrumbItem>
              </WorkspaceBreadcrumb>
              {isThreadWindow() ? (
                <SharedTooltipTrigger
                  side="bottom"
                  render={
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      className="shrink-0 [-webkit-app-region:no-drag]"
                      aria-label={gt`Return to main window`}
                      onClick={() =>
                        void returnThreadToMainWindow(scopeThreadRef(environmentId, threadId), {
                          viaEnvironmentId,
                          ...(props.autoConnect ? { connect: true } : {}),
                        })
                      }
                    />
                  }
                  label={gt`Return to main window`}
                >
                  <SquareArrowDownLeftIcon className="size-4" />
                </SharedTooltipTrigger>
              ) : null}
            </div>
          </WorkspacePageHeader>
        )}
      />
    </SidebarInset>
  );
}

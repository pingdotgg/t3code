import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { environmentTurnedOff } from "@t3tools/client-runtime/state/connections";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { Navigate } from "@tanstack/react-router";
import { useGT } from "gt-react";

import { environmentCatalog } from "~/connection/catalog";
import { isElectron } from "~/env";
import { textDirection } from "~/textDirection";
import { linkedThreadSurface } from "../../linkedThreadSurface";
import { useEnvironmentConnected, useEnvironmentLabel } from "../../state/environments";
import { useLinkedEnvironments } from "../../state/peerLinks";
import { buildThreadRouteParams } from "../../threadRoutes";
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
  const ownLabel = useEnvironmentLabel(environmentId);
  const connected = useEnvironmentConnected(environmentId);
  const catalog = useAtomValue(environmentCatalog.catalogValueAtom);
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
    label: ownLabel ?? linkedLabel ?? gt`a linked environment`,
    title: null,
  });
  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <LinkedThread
        key={surface.id}
        panelRef={null}
        surface={surface}
        visible
        // A machine removed here or switched off waits for "Connect to interact".
        autoConnect={
          props.autoConnect === true &&
          catalog.isReady &&
          !environmentTurnedOff(catalog, environmentId)
        }
        renderHeader={(title) => (
          <WorkspacePageHeader electron={isElectron} className="relative bg-background">
            <WorkspaceBreadcrumb ariaLabel={gt`Thread breadcrumb`}>
              <WorkspaceBreadcrumbItem current>
                <h1 className="truncate" dir={textDirection(title)}>
                  {title}
                </h1>
              </WorkspaceBreadcrumbItem>
            </WorkspaceBreadcrumb>
          </WorkspacePageHeader>
        )}
      />
    </SidebarInset>
  );
}

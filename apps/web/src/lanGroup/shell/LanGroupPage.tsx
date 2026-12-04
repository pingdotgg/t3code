import type { LanGroupId } from "@t3tools/contracts";
import { useNavigate } from "@tanstack/react-router";
import { ChevronRightIcon, NetworkIcon } from "lucide-react";
import { T, useGT } from "gt-react";

import { SidebarInset } from "../../components/ui/sidebar";
import {
  WorkspaceBreadcrumb,
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
} from "../../components/WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "../../components/WorkspacePageHeader";
import { isElectron } from "../../env";
import { getLanGroupClient } from "../client/hooks";
import { toastLanGroupFailure } from "./feedback";
import { useLanGroupStream } from "./groupStreams";
import { LanGroupView } from "./LanGroupView";

/** The title bar's trail: 局域网协作 › the group's name. */
export function LanGroupBreadcrumb({ name }: { readonly name: string | null }) {
  const gt = useGT();
  return (
    <WorkspaceBreadcrumb ariaLabel={gt("LAN group breadcrumb")}>
      <WorkspaceBreadcrumbItem className="gap-2">
        <NetworkIcon aria-hidden className="size-4 shrink-0" />
        <T>LAN groups</T>
      </WorkspaceBreadcrumbItem>
      {name !== null ? (
        <>
          <WorkspaceBreadcrumbSeparator>
            <ChevronRightIcon className="size-3.5" />
          </WorkspaceBreadcrumbSeparator>
          <WorkspaceBreadcrumbItem current>
            <h1 className="truncate">{name}</h1>
          </WorkspaceBreadcrumbItem>
        </>
      ) : null}
    </WorkspaceBreadcrumb>
  );
}

function LanGroupPageBody({ groupId }: { readonly groupId: LanGroupId }) {
  const gt = useGT();
  const navigate = useNavigate();
  const { view } = useLanGroupStream(groupId);
  const leave = async () => {
    const failed = await getLanGroupClient()
      .leave(groupId)
      .then(
        () => false,
        (error: unknown) => {
          toastLanGroupFailure(gt("Could not leave the group"), error);
          return true;
        },
      );
    if (!failed) void navigate({ to: "/" });
  };
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
      <WorkspacePageHeader electron={isElectron} className="relative bg-background">
        <LanGroupBreadcrumb name={view.snapshot?.group.name ?? null} />
      </WorkspacePageHeader>
      <LanGroupView groupId={groupId} view={view} surface="app" onLeave={() => void leave()} />
    </div>
  );
}

/** A LAN group in the app: chat, group board, and settings and invite, beside the sidebar. */
export function LanGroupPage({ groupId }: { readonly groupId: LanGroupId }) {
  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <LanGroupPageBody key={groupId} groupId={groupId} />
    </SidebarInset>
  );
}

import { useAtomValue } from "@effect/atom-react";
import { createEnvironmentShellSummaryAtom } from "@t3tools/client-runtime/state/shell";
import {
  createWorkspaceConnectionAtoms,
  isEnvironmentShellPending,
  projectWorkspaceState,
  workspaceConnectionStatusPresentation,
} from "@t3tools/client-runtime/state/workspace";
import { useNavigate } from "@tanstack/react-router";
import { Atom } from "effect/reactivity";
import { useMessages } from "gt-react";
import { RefreshCwIcon, WifiOffIcon } from "lucide-react";
import { memo, useState, type ReactNode } from "react";

import { environmentCatalog } from "../../connection/catalog";
import { useDeadlinePassed } from "../../hooks/useDeadline";
import { cn } from "../../lib/utils";
import { environmentPresentations } from "../../state/presentation";
import { environmentShell } from "../../state/shell";
import { useSidebarMobile } from "../ui/sidebar";

const STATUS_SHOW_DELAY_MS = 800;

const workspaceConnections = createWorkspaceConnectionAtoms({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  networkStatusValueAtom: environmentCatalog.networkStatusValueAtom,
  presentationAtom: environmentPresentations.presentationAtom,
});

const environmentShellSummaryAtom = createEnvironmentShellSummaryAtom({
  catalogValueAtom: environmentCatalog.catalogValueAtom,
  shellStateValueAtom: environmentShell.stateValueAtom,
  leftOutEnvironmentIdsAtom: workspaceConnections.leftOutEnvironmentIdsAtom,
});

const workspaceStateAtom = Atom.make((get) => {
  const environments = get(workspaceConnections.environmentsAtom);
  return projectWorkspaceState({
    isReady: get(workspaceConnections.isReadyAtom),
    networkStatus: get(environmentCatalog.networkStatusValueAtom),
    environments,
    shellSummary: get(environmentShellSummaryAtom),
    hasSyncingConnectedEnvironment: environments.some(
      (env) =>
        env.isEnabled &&
        env.connectionState === "connected" &&
        isEnvironmentShellPending(get(environmentShell.stateValueAtom(env.environmentId))),
    ),
  });
}).pipe(Atom.withLabel("web-workspace-state"));

export const SidebarConnectionStatus = memo(function SidebarConnectionStatus({
  onBackdrop,
  children,
}: {
  readonly onBackdrop: boolean;
  readonly children: ReactNode;
}) {
  const presentation = workspaceConnectionStatusPresentation(
    useAtomValue(workspaceStateAtom),
    useMessages(),
  );
  const navigate = useNavigate();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const [statusSince, setStatusSince] = useState(() => (presentation !== null ? Date.now() : null));
  if ((presentation !== null) !== (statusSince !== null)) {
    setStatusSince(presentation !== null ? Date.now() : null);
  }
  const delayElapsed = useDeadlinePassed(
    statusSince !== null ? statusSince + STATUS_SHOW_DELAY_MS : null,
  );
  const status =
    presentation === null ? null : presentation.syncing || delayElapsed ? presentation : null;

  if (status === null) return <>{children}</>;

  const Icon = status.syncing || status.showsProgress ? RefreshCwIcon : WifiOffIcon;
  const content = (
    <>
      <Icon aria-hidden className="size-3.5 shrink-0" />
      <span className="min-w-0 truncate">{status.label}</span>
    </>
  );
  const baseClassName =
    "relative z-10 flex h-7 min-w-0 items-center gap-1.5 text-xs font-medium tracking-tight md:ml-[var(--workspace-titlebar-content-left)]";

  if (status.syncing) {
    return (
      <span
        role="status"
        aria-live="polite"
        data-testid="sidebar-connection-status"
        data-status="syncing"
        className={cn(baseClassName, onBackdrop ? "text-white/90" : "text-foreground")}
      >
        {content}
      </span>
    );
  }

  return (
    <button
      type="button"
      aria-label={status.label}
      data-testid="sidebar-connection-status"
      data-status={status.showsProgress ? "reconnecting" : "offline"}
      onClick={() => {
        if (isMobile) setOpenMobile(false);
        void navigate({ to: "/settings/connections" });
      }}
      className={cn(
        baseClassName,
        "[-webkit-app-region:no-drag] cursor-pointer rounded-md text-left outline-hidden ring-ring focus-visible:ring-2 focus-visible:ring-inset",
        onBackdrop
          ? "text-white/80 hover:text-white"
          : "text-muted-foreground hover:text-foreground",
      )}
    >
      {content}
    </button>
  );
});

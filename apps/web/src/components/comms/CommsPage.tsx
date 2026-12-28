import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { TeamRelayStatus } from "@t3tools/contracts/teamRelay";
import { Link, Navigate, Outlet, useLocation } from "@tanstack/react-router";
import { T, useGT } from "gt-react";
import { createContext, useContext, type ReactNode } from "react";

import { isElectron } from "~/env";
import { workspaceAreaProps } from "~/lib/workspaceFocus";
import { WorkspacePaneContext } from "../split/splitViewContext";
import { SettingsScopeProvider } from "../settings/SettingsScopeContext";
import { Button } from "../ui/button";
import { Empty, EmptyContent, EmptyDescription, EmptyHeader, EmptyTitle } from "../ui/empty";
import { SidebarInset } from "../ui/sidebar";
import { Skeleton } from "../ui/skeleton";
import { WorkspaceBreadcrumb, WorkspaceBreadcrumbItem } from "../WorkspaceBreadcrumb";
import { WorkspacePageContainer } from "../WorkspacePageContainer";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { MessagingHeader } from "../teamRelay/MessagingHeader";
import { MessagingSignInPrompt } from "../teamRelay/MessagingSignInPrompt";
import { useTeamRelayChatEnvironmentId } from "../teamRelay/teamRelayAvailability";
import { COMMS_TAB_PATHS, type CommsTab } from "./comms.logic";
import { useCommsTabs } from "./useCommsTabs";

interface CommsContextValue {
  readonly environmentId: EnvironmentId;
  /** Null until the relay answered. */
  readonly status: TeamRelayStatus | null;
  readonly statusSettled: boolean;
  readonly tabs: ReadonlyArray<CommsTab>;
}

const CommsContext = createContext<CommsContextValue | null>(null);

export function useComms(): CommsContextValue {
  const value = useContext(CommsContext);
  if (value === null) throw new Error("Messaging tabs render inside CommsLayout or OrgBotsPage.");
  return value;
}

/**
 * Messaging: Team Relay chat, people, org admin and compliance, through the server whose key
 * talks to the relay. Tabs follow the role the relay reports; the relay still decides each call.
 */
export function CommsLayout() {
  const environmentId = useTeamRelayChatEnvironmentId();
  return (
    <SidebarInset
      {...workspaceAreaProps("team-relay", 1)}
      className="h-dvh min-h-0 overflow-hidden overscroll-y-none"
    >
      <div className="flex min-h-0 flex-1 flex-col">
        {environmentId === null ? (
          <>
            <MessagingHeader hideTitle />
            <SignInEmptyState />
          </>
        ) : (
          <CommsBody key={environmentId} environmentId={environmentId}>
            <Outlet />
          </CommsBody>
        )}
      </div>
    </SidebarInset>
  );
}

function CommsBody({
  environmentId,
  header = "messaging",
  embedded = false,
  children,
}: {
  readonly environmentId: EnvironmentId;
  readonly header?: "messaging" | "org-bots";
  readonly embedded?: boolean;
  readonly children: ReactNode;
}) {
  const { status, statusSettled, tabs } = useCommsTabs(environmentId);
  const onChat = useLocation({ select: (location) => location.pathname === COMMS_TAB_PATHS.chat });
  const signedOut = status?.state === "unbound" || status?.state === "not-configured";
  return (
    <CommsContext value={{ environmentId, status, statusSettled, tabs }}>
      {!embedded ? (
        header === "org-bots" ? (
          <OrgBotsHeader />
        ) : signedOut || !onChat ? (
          <MessagingHeader hideTitle={signedOut} />
        ) : null
      ) : null}
      {signedOut ? (
        <SignInEmptyState />
      ) : (
        // Bots and People reuse Settings rows, which read the scope; pin it to this server.
        <SettingsScopeProvider
          search={{ machine: environmentId }}
          singleEnvironment
          onChange={noop}
        >
          {children}
        </SettingsScopeProvider>
      )}
    </CommsContext>
  );
}

/** Embedded Messaging host used inside WorkspaceSplitHost without a duplicate SidebarInset. */
export function CommsEmbeddedHost({
  environmentId,
  embedded = false,
  children,
}: {
  readonly environmentId: EnvironmentId | null;
  readonly embedded?: boolean;
  readonly children: ReactNode;
}) {
  return (
    <div className="flex min-h-0 flex-1 flex-col bg-background">
      {environmentId === null ? (
        <>
          {!embedded ? <MessagingHeader hideTitle /> : null}
          <SignInEmptyState />
        </>
      ) : (
        <CommsBody key={environmentId} environmentId={environmentId} embedded={embedded}>
          {children}
        </CommsBody>
      )}
    </div>
  );
}

/** `/bots/org`: the relay's team bots and approvals, inside the Bots workspace. */
export function OrgBotsPage({
  embedded = false,
  children,
}: {
  readonly embedded?: boolean;
  readonly children: ReactNode;
}) {
  const environmentId = useTeamRelayChatEnvironmentId();
  if (environmentId === null) {
    return (
      <>
        {!embedded ? <OrgBotsHeader /> : null}
        <SignInEmptyState />
      </>
    );
  }
  return (
    <CommsBody
      key={environmentId}
      environmentId={environmentId}
      header="org-bots"
      embedded={embedded}
    >
      {children}
    </CommsBody>
  );
}

function OrgBotsHeader() {
  const gt = useGT();
  return (
    <WorkspacePageHeader electron={isElectron} className="relative bg-background">
      <WorkspaceBreadcrumb ariaLabel={gt`Bots breadcrumb`}>
        <WorkspaceBreadcrumbItem>
          <Link to="/bots" className="hover:text-foreground">
            <T>Bots</T>
          </Link>
        </WorkspaceBreadcrumbItem>
        <WorkspaceBreadcrumbItem current>
          <h1 className="truncate">
            <T>Org team bots</T>
          </h1>
        </WorkspaceBreadcrumbItem>
      </WorkspaceBreadcrumb>
    </WorkspacePageHeader>
  );
}

const noop = () => {};

function SignInEmptyState() {
  return (
    <div className="flex flex-1 items-center justify-center overflow-y-auto scrollbar-gutter-both p-6">
      <MessagingSignInPrompt variant="page" />
    </div>
  );
}

/**
 * A tab's page once the relay says who this is; a hidden tab sends its deep link back to Chat.
 * Chat and Bots don't wait on the role.
 */
export function CommsTabPage({
  tab,
  children,
}: {
  readonly tab: CommsTab;
  readonly children: (context: CommsContextValue) => ReactNode;
}) {
  const context = useComms();
  const pane = useContext(WorkspacePaneContext);
  if (!context.tabs.includes(tab)) {
    if (!context.statusSettled && tab !== "bots") return <CommsTabSkeleton />;
    if (pane?.isSplit) {
      return (
        <Empty className="flex-1">
          <EmptyHeader>
            <EmptyTitle>
              <T>Access unavailable</T>
            </EmptyTitle>
            <EmptyDescription>
              <T>You no longer have access to this item.</T>
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <div className="flex items-center gap-2">
              {pane.canGoBackInPane ? (
                <Button size="sm" variant="outline" onClick={pane.onGoBackInPane}>
                  <T>Back</T>
                </Button>
              ) : null}
              <Button size="sm" variant="outline" onClick={pane.onClosePane}>
                <T>Close pane</T>
              </Button>
            </div>
          </EmptyContent>
        </Empty>
      );
    }
    return <Navigate to="/messaging/chat" replace />;
  }
  return (
    <div className="topbar-scroll-fade flex-1 overflow-y-auto">
      <WorkspacePageContainer width="wide" className="gap-8">
        {children(context)}
      </WorkspacePageContainer>
    </div>
  );
}

function CommsTabSkeleton() {
  return (
    <WorkspacePageContainer width="wide">
      <Skeleton className="h-8 w-full" />
      <Skeleton className="h-8 w-full" />
    </WorkspacePageContainer>
  );
}

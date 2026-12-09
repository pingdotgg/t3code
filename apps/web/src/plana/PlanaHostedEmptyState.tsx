import { useAuth, useClerk, useOrganizationList } from "@clerk/react";
import { useAtomValue } from "@effect/atom-react";
import { T, Var } from "gt-react";

import { isElectron } from "../env";
import { retryClerkLoad, useClerkLoadFailed } from "../components/clerk/clerkLoadFailure";
import { useT3ConnectAuthPrompt } from "../components/clerk/useT3ConnectAuthPrompt";
import { Button } from "../components/ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyTitle,
} from "../components/ui/empty";
import { SidebarInset } from "../components/ui/sidebar";
import { WorkspacePageHeader } from "../components/WorkspacePageHeader";
import { relayEnvironmentDiscovery, sandboxEnsure } from "../state/relay";
import { useAtomCommand } from "../state/use-atom-command";

export function PlanaHostedEmptyState({
  appName,
  mode,
}: {
  readonly appName: string;
  readonly mode: "plana-hosted" | "plana-unconfigured";
}) {
  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden bg-background">
        <WorkspacePageHeader electron={isElectron} className="border-b border-border">
          <div className="flex items-center gap-2">
            <span className="text-sm font-medium text-foreground md:text-muted-foreground/60">
              {appName}
            </span>
          </div>
        </WorkspacePageHeader>

        <Empty className="flex-1">
          {mode === "plana-hosted" ? (
            <PlanaClerkSignInContent appName={appName} />
          ) : (
            <EmptyHeader>
              <EmptyTitle>
                <T>Sign-in is unavailable on this address</T>
              </EmptyTitle>
              <EmptyDescription>
                <T>
                  Configure a development Clerk key and Relay URL to test <Var>{appName}</Var>{" "}
                  sign-in here, or open the hosted app on its production domain.
                </T>
              </EmptyDescription>
            </EmptyHeader>
          )}
        </Empty>
      </div>
    </SidebarInset>
  );
}

function PlanaClerkSignInContent({ appName }: { readonly appName: string }) {
  const { isLoaded, isSignedIn, orgId } = useAuth({ treatPendingAsSignedOut: false });
  const clerk = useClerk();
  const {
    isLoaded: orgListLoaded,
    userMemberships,
    setActive,
  } = useOrganizationList({
    userMemberships: { pageSize: 20 },
  });
  const loadFailed = useClerkLoadFailed();
  const { openAuthPrompt } = useT3ConnectAuthPrompt();

  const signOutButton = (
    <Button
      size="sm"
      variant="ghost"
      onClick={() => void clerk.signOut({ redirectUrl: window.location.href })}
    >
      <T>Sign out</T>
    </Button>
  );

  if (isSignedIn) {
    if (!orgId) {
      if (!orgListLoaded) {
        return (
          <>
            <EmptyHeader>
              <EmptyTitle>
                <T>Preparing your workspace</T>
              </EmptyTitle>
              <EmptyDescription>
                <T>Checking your organization membership…</T>
              </EmptyDescription>
            </EmptyHeader>
            <EmptyContent>{signOutButton}</EmptyContent>
          </>
        );
      }

      const memberships = userMemberships.data ?? [];
      if (memberships.length === 0) {
        return (
          <>
            <EmptyHeader>
              <EmptyTitle>
                <T>Waiting for organization invite</T>
              </EmptyTitle>
              <EmptyDescription>
                <T>
                  Your account is not a member of an organization yet. Ask your administrator for an
                  invite, or sign in with another account.
                </T>
              </EmptyDescription>
            </EmptyHeader>
            <EmptyContent>{signOutButton}</EmptyContent>
          </>
        );
      }

      return (
        <>
          <EmptyHeader>
            <EmptyTitle>
              <T>Select your organization</T>
            </EmptyTitle>
            <EmptyDescription>
              <T>Choose an organization to open your workspace.</T>
            </EmptyDescription>
          </EmptyHeader>
          <EmptyContent>
            <div className="flex w-full flex-col gap-2">
              {memberships.map((membership) => (
                <Button
                  key={membership.organization.id}
                  size="sm"
                  variant="outline"
                  onClick={() => void setActive?.({ organization: membership.organization.id })}
                >
                  {membership.organization.name}
                </Button>
              ))}
            </div>
            {signOutButton}
          </EmptyContent>
        </>
      );
    }

    return (
      <>
        <EmptyHeader>
          <EmptyTitle>
            <T>Preparing your workspace</T>
          </EmptyTitle>
          <EmptyDescription>
            <T>Connecting to your cloud workspace…</T>
          </EmptyDescription>
        </EmptyHeader>
        <EmptyContent>
          <PlanaSandboxStatusCard />
          {signOutButton}
        </EmptyContent>
      </>
    );
  }

  return (
    <>
      <EmptyHeader>
        <EmptyTitle>
          <T>
            Sign in to <Var>{appName}</Var>
          </T>
        </EmptyTitle>
        <EmptyDescription>
          <T>Sign in with your organization account to open your workspace.</T>
        </EmptyDescription>
      </EmptyHeader>
      <EmptyContent>
        {loadFailed ? (
          <Button size="sm" onClick={retryClerkLoad}>
            <T>Retry sign-in</T>
          </Button>
        ) : (
          <Button size="sm" disabled={!isLoaded} onClick={openAuthPrompt}>
            <T>Sign in</T>
          </Button>
        )}
      </EmptyContent>
    </>
  );
}

/**
 * Pure exhaustive projection over `sandboxEnsure` and `relayEnvironmentDiscovery`.
 * Every state renders explicit status or recovery controls so no silent stall is representable.
 */
function PlanaSandboxStatusCard() {
  const ensureState = useAtomValue(sandboxEnsure.stateValueAtom);
  const discoveryState = useAtomValue(relayEnvironmentDiscovery.stateValueAtom);
  const retrySandbox = useAtomCommand(sandboxEnsure.retry, {
    reportFailure: false,
    reportDefect: false,
  });
  const refreshDiscovery = useAtomCommand(relayEnvironmentDiscovery.refresh, {
    reportFailure: false,
    reportDefect: false,
  });

  switch (ensureState._tag) {
    case "provisioning":
      return (
        <div className="w-full rounded-xl border border-border/70 bg-muted/35 p-3 text-left">
          <p className="font-medium">
            <T>Waking your workspace…</T>
          </p>
        </div>
      );
    case "failed":
      return (
        <div className="flex w-full items-center justify-between gap-3 rounded-xl border border-border/70 bg-muted/35 p-3 text-left">
          <p className="font-medium">
            <T>Could not prepare your workspace.</T>
          </p>
          <Button size="sm" variant="outline" onClick={() => void retrySandbox(undefined)}>
            <T>Retry</T>
          </Button>
        </div>
      );
    case "unavailable":
      return (
        <div className="flex w-full items-center justify-between gap-3 rounded-xl border border-border/70 bg-muted/35 p-3 text-left">
          <p className="font-medium">
            <T>Cloud workspaces are unavailable on this relay.</T>
          </p>
          <Button size="sm" variant="outline" onClick={() => void retrySandbox(undefined)}>
            <T>Retry</T>
          </Button>
        </div>
      );
    case "registered":
      return (
        <div className="flex w-full items-center justify-between gap-3 rounded-xl border border-border/70 bg-muted/35 p-3 text-left">
          <p className="font-medium">
            <T>Opening your workspace…</T>
          </p>
          <Button size="sm" variant="outline" onClick={() => void retrySandbox(undefined)}>
            <T>Retry</T>
          </Button>
        </div>
      );
    case "idle":
      if (discoveryState.offline) {
        return (
          <div className="flex w-full items-center justify-between gap-3 rounded-xl border border-border/70 bg-muted/35 p-3 text-left">
            <p className="font-medium">
              <T>You are offline. Reconnect to open your workspace.</T>
            </p>
            <Button size="sm" variant="outline" onClick={() => void refreshDiscovery(undefined)}>
              <T>Retry</T>
            </Button>
          </div>
        );
      }
      if (discoveryState.error._tag === "Some") {
        return (
          <div className="flex w-full items-center justify-between gap-3 rounded-xl border border-border/70 bg-muted/35 p-3 text-left">
            <p className="font-medium">
              <T>Could not reach the workspace relay.</T>
            </p>
            <Button size="sm" variant="outline" onClick={() => void refreshDiscovery(undefined)}>
              <T>Retry</T>
            </Button>
          </div>
        );
      }
      return (
        <div className="w-full rounded-xl border border-border/70 bg-muted/35 p-3 text-left">
          <p className="font-medium">
            <T>Checking your workspace…</T>
          </p>
        </div>
      );
    default: {
      const _exhaustive: never = ensureState;
      return _exhaustive;
    }
  }
}

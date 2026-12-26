import { useAuth, useClerk, useUser } from "@clerk/react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { T, useGT, useMessages } from "gt-react";
import { CircleUserRoundIcon, LogInIcon, LogOutIcon, RotateCwIcon } from "lucide-react";
import { useState } from "react";

import { retryClerkLoad, useClerkLoadFailed } from "../clerk/clerkLoadFailure";
import { useT3ChatLink } from "../clerk/useT3ChatLink";
import { useT3ConnectAuthPrompt } from "../clerk/useT3ConnectAuthPrompt";
import { Button } from "../ui/button";
import { Skeleton } from "../ui/skeleton";
import { toastManager } from "../ui/toast";
import { AccountMobileClientsSection } from "./AccountMobileClientsSection";
import { AccountT3ChatSection } from "./AccountT3ChatSection";
import { AccountT3ConnectSection } from "./AccountT3ConnectSection";
import { SettingsPageContainer, SettingsRow, SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

function AccountProfileSection() {
  const setting = useSearchableSetting();
  const gt = useGT();
  const m = useMessages();
  const clerk = useClerk();
  const { isLoaded, isSignedIn } = useAuth();
  const { user } = useUser();
  const loadFailed = useClerkLoadFailed();
  const { openAuthPrompt } = useT3ConnectAuthPrompt();
  const [signingOut, setSigningOut] = useState(false);

  const handleSignOut = async () => {
    if (signingOut) return;
    setSigningOut(true);
    const error = await clerk.signOut({ redirectUrl: window.location.href }).then(
      () => null,
      (cause: unknown) => cause,
    );
    setSigningOut(false);
    if (error !== null) {
      toastManager.add({
        type: "error",
        title: gt`Could not sign out`,
        description: thrownErrorMessage(error, m) ?? gt`Try again.`,
      });
    }
  };

  if (loadFailed) {
    return (
      <SettingsSection {...setting("account")}>
        <SettingsRow
          title={gt`Could not load T3 Connect`}
          description={gt`Reload to try again.`}
          control={
            <Button size="sm" variant="outline" onClick={retryClerkLoad}>
              <RotateCwIcon aria-hidden="true" />
              <T>Retry T3 Connect</T>
            </Button>
          }
        />
      </SettingsSection>
    );
  }

  if (!isLoaded) {
    return (
      <SettingsSection {...setting("account")}>
        <div aria-label={gt`Loading account`} className="px-3 py-3.5 sm:px-4" role="status">
          <div className="flex items-center gap-3">
            <Skeleton shape="pill" className="size-9 shrink-0" />
            <div className="flex-1 space-y-2">
              <Skeleton className="h-3.5 w-36" />
              <Skeleton className="h-3 w-48" />
            </div>
          </div>
        </div>
      </SettingsSection>
    );
  }

  if (!isSignedIn) {
    return (
      <SettingsSection {...setting("account")}>
        <SettingsRow
          title={gt`T3 Connect`}
          description={gt`Sign in to sync environments, tunnels, and mobile notifications.`}
          control={
            <Button size="sm" onClick={openAuthPrompt}>
              <LogInIcon aria-hidden="true" />
              <T>Sign in</T>
            </Button>
          }
        />
      </SettingsSection>
    );
  }

  const primaryEmail = user?.primaryEmailAddress?.emailAddress?.trim() || null;
  const fullName = user?.fullName?.trim() || user?.username?.trim() || null;
  const displayName = fullName ?? primaryEmail ?? gt`Signed in`;
  const secondaryLabel = primaryEmail && primaryEmail !== displayName ? primaryEmail : null;
  const avatarUrl = user?.imageUrl?.trim() || null;

  return (
    <SettingsSection {...setting("account")}>
      <div className="flex flex-col gap-3 px-3 py-3 sm:flex-row sm:items-center sm:justify-between sm:gap-4 sm:px-4">
        <div className="flex min-w-0 items-center gap-3">
          {avatarUrl ? (
            <img
              src={avatarUrl}
              alt=""
              className="size-9 shrink-0 rounded-full border border-border/60 object-cover"
            />
          ) : (
            <div
              aria-hidden="true"
              className="flex size-9 shrink-0 items-center justify-center rounded-full border border-border/60 bg-muted/25 text-muted-foreground"
            >
              <CircleUserRoundIcon className="size-4.5" />
            </div>
          )}
          <div className="min-w-0">
            <h3 dir="auto" className="truncate text-sm font-medium text-foreground">
              {displayName}
            </h3>
            {secondaryLabel ? (
              <p className="truncate text-xs text-muted-foreground">{secondaryLabel}</p>
            ) : null}
          </div>
        </div>
        <div className="flex shrink-0 flex-wrap items-center gap-2">
          <Button size="sm" variant="outline" onClick={() => clerk.openUserProfile()}>
            <T>Manage profile</T>
          </Button>
          <Button
            size="sm"
            variant="ghost-muted"
            disabled={signingOut}
            onClick={() => void handleSignOut()}
          >
            <LogOutIcon aria-hidden="true" />
            {signingOut ? <T>Signing out…</T> : <T>Sign out</T>}
          </Button>
        </div>
      </div>
    </SettingsSection>
  );
}

function ConnectedAccountSections() {
  // Shared between T3 Connect and T3 Chat so link/unlink pending state and linkUrl stay in sync.
  const t3Chat = useT3ChatLink();
  return (
    <>
      <AccountT3ConnectSection t3Chat={t3Chat} />
      <AccountT3ChatSection t3Chat={t3Chat} />
      <AccountMobileClientsSection />
    </>
  );
}

export function AccountSettingsPanel() {
  const { isLoaded, isSignedIn } = useAuth();
  const loadFailed = useClerkLoadFailed();
  const showConnectedSections = !loadFailed && isLoaded && isSignedIn;

  return (
    <SettingsPageContainer>
      <AccountProfileSection />
      {showConnectedSections ? <ConnectedAccountSections /> : null}
    </SettingsPageContainer>
  );
}

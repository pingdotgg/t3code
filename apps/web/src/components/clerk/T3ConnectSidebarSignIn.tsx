import { useUiTranslation } from "~/hooks/useUiTranslation";
import { UserButton, useAuth } from "@clerk/react";
import { managedCapabilityDenial } from "@t3tools/client-runtime/contract-labels";
import { useMessages } from "gt-react";
import { LogInIcon, RotateCwIcon, TriangleAlertIcon, XIcon } from "lucide-react";
import { useState } from "react";

import { hasCloudPublicConfig } from "../../cloud/publicConfig";
import { usePrimaryManagedPolicy } from "../../state/managedPolicy";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SidebarMenu, SidebarMenuButton, SidebarMenuItem } from "../ui/sidebar";
import { retryClerkLoad, useClerkLoadFailed } from "./clerkLoadFailure";
import { T3_CONNECT_ACCOUNT_PAGES } from "./T3ConnectAccountPages";
import { useT3ConnectAuthPrompt } from "./useT3ConnectAuthPrompt";

export function T3ConnectSidebarSignIn() {
  if (!hasCloudPublicConfig()) return null;

  return <ConfiguredT3ConnectSidebarSignIn />;
}

export function T3ConnectMainSidebarNotice() {
  if (!hasCloudPublicConfig()) return null;

  return <ConfiguredT3ConnectMainSidebarNotice />;
}

export function T3ConnectSidebarAvatar() {
  if (!hasCloudPublicConfig()) return null;

  return <ConfiguredT3ConnectSidebarAvatar />;
}

function ConfiguredT3ConnectSidebarAvatar() {
  const { isLoaded, isSignedIn } = useAuth();
  const m = useMessages();

  if (!isLoaded || !isSignedIn) return null;

  return (
    <UserButton
      appearance={{
        elements: {
          avatarBox: "size-7",
          // Clerk's unlayered trigger reset (padding, radius, background) beats layered utilities.
          userButtonTrigger: "mb-1! rounded-lg! p-1! hover:bg-sidebar-row-hover!",
        },
      }}
    >
      {T3_CONNECT_ACCOUNT_PAGES.map((page) => (
        <UserButton.UserProfilePage
          key={page.url}
          label={m(page.label)}
          labelIcon={page.icon}
          url={page.url}
        >
          {page.content}
        </UserButton.UserProfilePage>
      ))}
    </UserButton>
  );
}

function ConfiguredT3ConnectSidebarSignIn() {
  const t = useUiTranslation();
  const { isLoaded, isSignedIn } = useAuth();
  const loadFailed = useClerkLoadFailed();
  const { openAuthPrompt } = useT3ConnectAuthPrompt();

  if (loadFailed) {
    return (
      <SidebarMenu>
        <SidebarMenuItem>
          <SidebarMenuButton onClick={retryClerkLoad}>
            <RotateCwIcon />
            <span>{t("Retry T3 Connect")}</span>
          </SidebarMenuButton>
        </SidebarMenuItem>
      </SidebarMenu>
    );
  }
  if (!isLoaded || isSignedIn) return null;

  return (
    <SidebarMenu>
      <SidebarMenuItem>
        <SidebarMenuButton onClick={openAuthPrompt}>
          <LogInIcon />
          <span>{t("Sign in to T3 Connect")}</span>
        </SidebarMenuButton>
      </SidebarMenuItem>
    </SidebarMenu>
  );
}

export type T3ConnectMainSidebarNoticeKind = "sign-in" | "retry";

export function resolveT3ConnectMainSidebarNoticeKind(input: {
  readonly cloudConfigured: boolean;
  readonly isLoaded: boolean;
  readonly isSignedIn: boolean | undefined;
  readonly loadFailed: boolean;
  readonly connectDenial: string | undefined;
  readonly dismissed: boolean;
}): T3ConnectMainSidebarNoticeKind | null {
  if (!input.cloudConfigured || input.connectDenial !== undefined || input.dismissed) {
    return null;
  }
  if (input.loadFailed) return "retry";
  if (!input.isLoaded || input.isSignedIn) return null;
  return "sign-in";
}

export function T3ConnectMainSidebarNoticeBanner({
  kind,
  onAction,
  onDismiss,
}: {
  readonly kind: T3ConnectMainSidebarNoticeKind;
  readonly onAction: () => void;
  readonly onDismiss: () => void;
}) {
  const t = useUiTranslation();
  const isRetry = kind === "retry";
  const title = isRetry ? t("T3 Connect failed to load") : t("T3 Connect not signed in");
  const actionLabel = isRetry ? t("Retry") : t("Sign in");
  const tooltip = isRetry
    ? t("T3 Connect sign-in did not load. Check your connection, then try again.")
    : t("Sign in to T3 Connect");

  return (
    <div
      data-slot="t3-connect-signin-notice"
      className="relative mx-(--sidebar-row-content-inset) flex min-h-8 shrink-0 items-center overflow-hidden rounded-lg bg-warning-surface text-2xs leading-4 font-medium text-warning-foreground transition-colors has-[button[data-t3-connect-notice-action]:hover]:bg-warning/16"
    >
      <SharedTooltipTrigger
        render={
          <button
            type="button"
            data-t3-connect-notice-action=""
            aria-label={tooltip}
            className="flex min-w-0 flex-1 cursor-pointer items-center gap-2 px-2.5 py-1.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            onClick={onAction}
          >
            {isRetry ? (
              <RotateCwIcon aria-hidden="true" className="size-3.5 shrink-0" />
            ) : (
              <TriangleAlertIcon aria-hidden="true" className="size-3.5 shrink-0" />
            )}
            <span className="min-w-0 flex-1 truncate">{title}</span>
            <span className="shrink-0 underline decoration-current/45 underline-offset-2">
              {actionLabel}
            </span>
          </button>
        }
        label={tooltip}
        side="top"
      />
      <SharedTooltipTrigger
        render={
          <button
            type="button"
            aria-label={t("Dismiss T3 Connect notice")}
            className="mr-1 flex size-5 shrink-0 cursor-pointer items-center justify-center rounded-md opacity-70 outline-none hover:opacity-100 focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
            onClick={onDismiss}
          >
            <XIcon aria-hidden="true" className="size-3.5 shrink-0" />
          </button>
        }
        label={t("Dismiss")}
        side="top"
      />
    </div>
  );
}

function ConfiguredT3ConnectMainSidebarNotice() {
  const { isLoaded, isSignedIn } = useAuth();
  const loadFailed = useClerkLoadFailed();
  const { openAuthPrompt } = useT3ConnectAuthPrompt();
  const connectDenial = managedCapabilityDenial(usePrimaryManagedPolicy(), "connect");
  const [dismissed, setDismissed] = useState(false);

  if (isSignedIn && dismissed) {
    setDismissed(false);
  }

  const kind = resolveT3ConnectMainSidebarNoticeKind({
    cloudConfigured: true,
    isLoaded,
    isSignedIn,
    loadFailed,
    connectDenial,
    dismissed,
  });
  if (kind === null) return null;

  return (
    <T3ConnectMainSidebarNoticeBanner
      kind={kind}
      onAction={kind === "retry" ? retryClerkLoad : openAuthPrompt}
      onDismiss={() => setDismissed(true)}
    />
  );
}

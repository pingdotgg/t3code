import { T3CHAT_PLAN_TUNNEL_LIMITS, type RelayT3ChatLink } from "@t3tools/contracts/relay";
import { T, useGT, Var } from "gt-react";
import { MessageSquareIcon } from "lucide-react";
import type { ReactNode } from "react";

import { useManagedTunnelUsage } from "../../cloud/managedRelayState";
import { useT3ChatLink } from "../clerk/useT3ChatLink";
import { T3CHAT_SUBSCRIPTION_URL } from "../cloud/TunnelUsage";
import { Button } from "../ui/button";
import { Skeleton } from "../ui/skeleton";
import { AccountItemRow, AccountSectionRefreshButton } from "./AccountSectionLayout";
import { SettingsSection } from "./settingsLayout";
import { useSearchableSetting } from "./settingsSearch";

function planLabel(link: RelayT3ChatLink): ReactNode {
  switch (link.plan) {
    case "premier":
      return (
        <T>
          Premier · up to <Var>{T3CHAT_PLAN_TUNNEL_LIMITS.premier}</Var> tunnels
        </T>
      );
    case "pro":
      return (
        <T>
          Pro · up to <Var>{T3CHAT_PLAN_TUNNEL_LIMITS.pro}</Var> tunnels.{" "}
          <a
            className="underline"
            href={T3CHAT_SUBSCRIPTION_URL}
            target="_blank"
            rel="noopener noreferrer"
          >
            Upgrade on T3 Chat
          </a>{" "}
          to Premier for <Var>{T3CHAT_PLAN_TUNNEL_LIMITS.premier}</Var>.
        </T>
      );
    case "free":
      return (
        <T>
          <a
            className="underline"
            href={T3CHAT_SUBSCRIPTION_URL}
            target="_blank"
            rel="noopener noreferrer"
          >
            Upgrade on T3 Chat
          </a>{" "}
          for more tunnels
        </T>
      );
  }
}

/** Links a T3 Chat account so paid subscribers get more tunnels. */
export function AccountT3ChatSection() {
  const setting = useSearchableSetting();
  const { linkState, pending, linkUrl, link: handleLink, unlink: handleUnlink } = useT3ChatLink();
  const usage = useManagedTunnelUsage();
  const gt = useGT();

  const data = linkState.data;
  const link = data?.link ?? null;

  return (
    <SettingsSection
      {...setting("account-t3-chat")}
      description={gt`Link a paid T3 Chat account for more T3 Connect tunnels: up to ${{ pro: T3CHAT_PLAN_TUNNEL_LIMITS.pro }} with Pro, ${{ premier: T3CHAT_PLAN_TUNNEL_LIMITS.premier }} with Premier.`}
      headerAction={
        <AccountSectionRefreshButton
          disabled={pending !== null}
          isPending={linkState.isPending}
          onClick={usage.refresh}
        />
      }
    >
      {linkState.error ? (
        <div className="px-3 py-3 text-xs sm:px-4" role="alert">
          <p className="font-medium text-destructive-foreground">
            <T>Could not load T3 Chat link</T>
          </p>
          <p className="mt-0.5 text-muted-foreground">{linkState.error}</p>
        </div>
      ) : data === null ? (
        <div aria-label={gt`Loading T3 Chat link`} className="px-3 py-3 sm:px-4" role="status">
          <div className="flex items-center gap-3">
            <Skeleton shape="card" className="size-8 shrink-0" />
            <div className="flex-1 space-y-2">
              <Skeleton className="h-3.5 w-32" />
              <Skeleton className="h-3 w-48" />
            </div>
          </div>
        </div>
      ) : !data.available ? (
        <p className="px-3 py-3 text-xs text-muted-foreground sm:px-4">
          <T>This T3 Connect server does not support T3 Chat linking.</T>
        </p>
      ) : (
        <AccountItemRow icon={<MessageSquareIcon className="size-4" />}>
          <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:gap-4">
            <div className="min-w-0 flex-1">
              <h3 className="truncate text-sm leading-4.5 font-medium text-foreground">
                {link ? link.email : gt`Not linked`}
              </h3>
              <p className="mt-1 text-xs leading-4.5 text-muted-foreground">
                {link ? (
                  planLabel(link)
                ) : linkUrl ? (
                  <T>
                    Confirm on{" "}
                    <a
                      className="underline"
                      href={linkUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                    >
                      t3.chat
                    </a>
                    , then select Refresh.
                  </T>
                ) : (
                  gt`You confirm the link on t3.chat.`
                )}
              </p>
            </div>
            <div className="shrink-0">
              {link ? (
                <Button
                  size="sm"
                  variant="destructive-outline"
                  disabled={pending !== null}
                  onClick={() => void handleUnlink()}
                >
                  {pending === "unlink" ? gt`Unlinking…` : gt`Unlink`}
                </Button>
              ) : (
                <Button size="sm" disabled={pending !== null} onClick={() => void handleLink()}>
                  {pending === "link" ? gt`Opening…` : gt`Link T3 Chat`}
                </Button>
              )}
            </div>
          </div>
        </AccountItemRow>
      )}
    </SettingsSection>
  );
}

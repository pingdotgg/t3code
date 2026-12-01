import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts";
import {
  bankedResets,
  collectLimitAccounts,
  RESET_CREDIT_EXPIRY_WARNING_MS,
} from "@t3tools/shared/usageLimits";
import { formatDuration } from "@t3tools/shared/usageLimitsCopy";
import { useGT, useMessages } from "gt-react";
import { TicketIcon } from "lucide-react";
import { memo } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { environmentPresentations } from "../../state/presentation";
import { SidebarMenuButton, SidebarMenuItem, useSidebarMobile } from "../ui/sidebar";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

/** Banked resets are lost when they expire, so a red dot flags one that expires soon. */
export const SidebarResetCreditsItem = memo(function SidebarResetCreditsItem() {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const { isMobile, setOpenMobile } = useSidebarMobile();
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const now = Date.parse(`${useNowMinute()}:00Z`);
  const banked = bankedResets(collectLimitAccounts(presentations), now);
  if (!banked) return null;

  const { count, soonest } = banked;
  const expiringSoon =
    soonest !== null && soonest.expiresAt - now <= RESET_CREDIT_EXPIRY_WARNING_MS;
  const label = soonest
    ? gt(
        "{count, plural, one {{count} reset banked} other {{count} resets banked}} · {provider} reset expires in {expires}",
        {
          count,
          provider:
            PROVIDER_DISPLAY_NAMES[soonest.account.driver] ?? String(soonest.account.driver),
          expires: formatDuration(soonest.expiresAt - now, messages),
        },
      )
    : gt("{count, plural, one {{count} reset banked} other {{count} resets banked}}", { count });

  return (
    <SidebarMenuItem className="shrink-0">
      <SharedTooltipTrigger
        render={
          <SidebarMenuButton
            aria-label={label}
            size="icon"
            onClick={() => {
              if (isMobile) setOpenMobile(false);
              void navigate({ to: "/usage" });
            }}
          >
            <TicketIcon />
          </SidebarMenuButton>
        }
        label={label}
      />
      {expiringSoon ? (
        <span
          aria-hidden
          className="pointer-events-none absolute top-1.5 right-1.5 size-2 rounded-full bg-destructive ring-2 ring-sidebar"
        />
      ) : null}
    </SidebarMenuItem>
  );
});

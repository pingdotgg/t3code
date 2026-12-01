import { useAtomValue } from "@effect/atom-react";
import { useNavigate } from "@tanstack/react-router";
import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts";
import { collectLimitAccounts, expiringResetCredit } from "@t3tools/shared/usageLimits";
import { formatDuration } from "@t3tools/shared/usageLimitsCopy";
import { useGT, useMessages } from "gt-react";
import { HourglassIcon } from "lucide-react";
import { memo } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { environmentPresentations } from "../../state/presentation";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

/** Banked resets are lost when they expire, so warn while there is still time to spend one. */
export const SidebarResetCreditExpiryPill = memo(function SidebarResetCreditExpiryPill() {
  const gt = useGT();
  const messages = useMessages();
  const navigate = useNavigate();
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const now = Date.parse(`${useNowMinute()}:00Z`);
  const expiring = expiringResetCredit(collectLimitAccounts(presentations), now);
  if (!expiring) return null;

  const { account } = expiring;
  const provider = PROVIDER_DISPLAY_NAMES[account.driver] ?? String(account.driver);
  const expires = formatDuration(expiring.expiresAt - now, messages);
  const title = gt("{provider} reset expires in {expires}", { provider, expires });
  const name = account.displayName ?? account.sourceLabel ?? provider;
  const credit = expiring.label ?? gt("Reset credit");
  const description = gt(
    "{credit} on {name} expires in {expires}. Use it from Usage before it is lost.",
    { credit, name, expires },
  );

  return (
    <SharedTooltipTrigger
      render={
        <button
          type="button"
          aria-label={description}
          className="mx-(--sidebar-row-content-inset) flex min-h-7 shrink-0 items-center gap-2 rounded-lg bg-warning/12 px-2 py-1.5 text-left text-2xs leading-4 font-medium text-warning transition-colors hover:bg-warning/18 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset focus-visible:outline-none"
          onClick={() => void navigate({ to: "/usage" })}
        />
      }
      label={description}
    >
      <HourglassIcon className="size-3.5 shrink-0" />
      <span className="min-w-0 wrap-break-word">{title}</span>
    </SharedTooltipTrigger>
  );
});

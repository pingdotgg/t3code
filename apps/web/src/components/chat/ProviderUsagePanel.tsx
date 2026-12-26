import { useAtomValue } from "@effect/atom-react";
import {
  collectLimitAccounts,
  collectLimitPools,
  usageLimitDisplayPercent,
} from "@t3tools/shared/usageLimits";
import { formatResetsIn } from "@t3tools/shared/usageLimitsCopy";
import { useGT, useMessages } from "gt-react";
import { Fragment } from "react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { useQuotaRefresh } from "../../hooks/useQuotaRefresh";
import { useClientSettings } from "../../hooks/useSettings";
import { cn } from "../../lib/utils";
import { environmentPresentations } from "../../state/presentation";
import { providerClients } from "../settings/providerDriverMeta";
import { ScrollArea } from "../ui/scroll-area";
import { Tooltip, TooltipPopup, TooltipTrigger } from "../ui/tooltip";
import { ProviderInstanceIcon } from "./ProviderInstanceIcon";
import { nextPoolReset, paceTone, providerUsageWindows } from "./ThreadDetailsUsage.logic";

/** Remaining limits of every provider on every environment, between the details card and agent tree. */
export function ProviderUsagePanel() {
  const gt = useGT();
  const m = useMessages();
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const showUsed = useClientSettings((settings) => settings.usageLimitsShowUsed);
  const now = Date.parse(`${useNowMinute()}:00Z`);
  useQuotaRefresh();
  const providers = collectLimitPools(collectLimitAccounts(presentations), now)
    .map((pool) => ({ driver: pool.driver, windows: providerUsageWindows(pool) }))
    .filter((provider) => provider.windows.length > 0);
  if (providers.length === 0) return null;
  const title = showUsed ? gt`Used by provider` : gt`Remaining by provider`;
  return (
    <section
      aria-label={title}
      className="dropdown-glass pointer-events-auto isolate flex min-h-0 flex-col overflow-hidden rounded-2xl"
      data-provider-usage
      // Themes style the details card by this attribute, as for the agent tree.
      data-thread-details-card
    >
      <h3 className="shrink-0 px-4 pt-3 pb-1 text-2xs font-medium text-muted-foreground select-none">
        {title}
      </h3>
      <ScrollArea scrollFade className="min-h-0 flex-1">
        <div className="grid grid-cols-[auto_minmax(3rem,1fr)_auto] items-center gap-x-3 gap-y-1 px-4 pt-1 pb-3 text-xs">
          {providers.map(({ driver, windows }) => {
            const label = providerClients.get(driver)?.label ?? driver;
            const weekly =
              windows.find((window) => window.id === "seven_day") ??
              windows.find((window) => window.kind === "weekly");
            const session =
              windows.find((window) => window.id === "five_hour") ??
              windows.find((window) => window.kind === "session");
            const resets = [session, weekly].flatMap((window) => {
              const reset = window && nextPoolReset(window, now);
              const text = reset && formatResetsIn(reset.member.window, now, m, "refill");
              return text ? [`${window.label} ${text}`] : [];
            });
            return (
              <div key={driver} className="col-span-3 grid grid-cols-subgrid items-center gap-y-1">
                <h4 className="col-span-3 flex items-center gap-2 pt-1 font-medium">
                  <ProviderInstanceIcon
                    driverKind={driver}
                    displayName={label}
                    iconClassName="size-4"
                  />
                  <span className="truncate">{label}</span>
                  {resets.length > 0 ? (
                    <span className="ms-auto shrink-0 text-2xs font-normal text-muted-foreground">
                      {resets.join(" · ")}
                    </span>
                  ) : null}
                </h4>
                {windows.map((window) => {
                  const displayed = usageLimitDisplayPercent(window.remainingPercent, showUsed);
                  const timeLeft = window.paceRemainingPercent;
                  const tick =
                    timeLeft === null ? null : usageLimitDisplayPercent(timeLeft, showUsed);
                  const tone = paceTone(window.remainingPercent, timeLeft);
                  const row = (
                    <div className="col-span-3 grid h-5 grid-cols-subgrid items-center">
                      <span className="max-w-28 truncate text-muted-foreground">
                        {window.label}
                      </span>
                      <span
                        aria-hidden
                        className="relative h-[3px] rounded-full bg-muted-foreground/30 dark:bg-muted-foreground/20 forced-colors:outline"
                      >
                        <span
                          className={cn(
                            "absolute inset-y-0 left-0 rounded-full forced-colors:bg-[Highlight]",
                            tone === "error"
                              ? "bg-error"
                              : tone === "warning"
                                ? "bg-warning"
                                : "bg-foreground/80",
                          )}
                          style={{ width: `${displayed}%` }}
                        />
                        {tick !== null ? (
                          // Where the bar would end if usage kept pace with the time left.
                          <span
                            className="absolute -inset-y-0.5 w-0.5 -translate-x-1/2 rounded-full bg-foreground forced-colors:outline"
                            style={{ left: `clamp(1px, ${tick}%, calc(100% - 1px))` }}
                          />
                        ) : null}
                      </span>
                      <span className="text-end font-medium tabular-nums">{displayed}%</span>
                    </div>
                  );
                  if (timeLeft === null) return <Fragment key={window.id}>{row}</Fragment>;
                  return (
                    <Tooltip key={window.id}>
                      <TooltipTrigger render={row} />
                      <TooltipPopup>{gt`${{ timeLeft }}% of the window left`}</TooltipPopup>
                    </Tooltip>
                  );
                })}
              </div>
            );
          })}
        </div>
      </ScrollArea>
    </section>
  );
}

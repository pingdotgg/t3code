import { useAtomValue } from "@effect/atom-react";
import {
  collectHttpQuotaSources,
  collectLimitAccounts,
  collectLimitPools,
  displayLimitWindows,
  remainingPercent,
} from "@t3tools/shared/usageLimits";
import { formatResetsIn } from "@t3tools/shared/usageLimitsCopy";
import { T, useGT, useMessages } from "gt-react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { environmentPresentations } from "../../state/presentation";
import { providerClients } from "../settings/providerDriverMeta";

export function SidebarUsageSummary() {
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const minute = useNowMinute();
  const now = Date.parse(`${minute}:00Z`);
  const gt = useGT();
  const m = useMessages();
  const pools = collectLimitPools(collectLimitAccounts(presentations), now);
  const groups = [
    ...pools.map((pool) => ({
      key: pool.driver,
      label: providerClients.get(pool.driver)?.label ?? pool.driver,
      windows: displayLimitWindows(pool).map((window) => {
        const reset = window.resets.find(
          (reset) => reset.at > now && (window.members.length === 1 || reset.restoresPercent > 0),
        );
        return {
          id: window.id,
          label: window.label,
          remaining: window.remainingPercent,
          reset: reset ? formatResetsIn(reset.member.window, now, m) : null,
        };
      }),
    })),
    ...collectHttpQuotaSources(presentations).flatMap((source) =>
      (source.quotaAccounts ?? []).map((account) => ({
        key: JSON.stringify([source.key, account.id]),
        label: `${source.label} · ${account.label}`,
        windows: account.windows.map((window) => ({
          id: window.id,
          label: window.label,
          remaining: remainingPercent(window),
          reset: formatResetsIn(window, now, m),
        })),
      })),
    ),
  ];

  return (
    <div className="w-64 space-y-3 py-1">
      <div className="font-medium">{gt("Usage limits")}</div>
      {groups.length === 0 ? (
        <p className="text-muted-foreground">
          <T>No provider on the selected environments reports subscription limits.</T>
        </p>
      ) : null}
      {groups.map((group) => (
        <div key={group.key} className="space-y-2">
          <div className="font-medium">{group.label}</div>
          {group.windows.map((window) => (
            <div key={window.id} className="space-y-1">
              <div className="flex items-center justify-between gap-3">
                <span className="text-muted-foreground">{window.label}</span>
                <span className="font-medium tabular-nums">
                  {gt("{remaining}% left", { remaining: window.remaining })}
                </span>
              </div>
              <div aria-hidden className="h-[3px] rounded-full bg-muted-foreground/30">
                <div
                  className="h-full rounded-full bg-foreground/80"
                  style={{ width: `${window.remaining}%` }}
                />
              </div>
              {window.reset ? <div className="text-muted-foreground">{window.reset}</div> : null}
            </div>
          ))}
        </div>
      ))}
    </div>
  );
}

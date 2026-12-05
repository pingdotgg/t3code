import { useAtomValue } from "@effect/atom-react";
import { DEFAULT_INTERFACE_FONT_SIZE } from "@t3tools/contracts";
import {
  collectHttpQuotaSources,
  collectLimitAccounts,
  collectLimitPools,
  displayLimitWindows,
  remainingPercent,
} from "@t3tools/shared/usageLimits";
import { collectLimitNotices, formatResetsIn } from "@t3tools/shared/usageLimitsCopy";
import { T, useGT, useMessages } from "gt-react";

import { useNowMinute } from "../../hooks/useNowMinute";
import { useViewportSize } from "../../hooks/useViewportSize";
import { useClientSettings } from "../../hooks/useSettings";
import { environmentPresentations } from "../../state/presentation";
import { providerClients } from "../settings/providerDriverMeta";

export function SidebarUsageSummary() {
  const presentations = useAtomValue(environmentPresentations.presentationsWithProvidersAtom);
  const minute = useNowMinute();
  const now = Date.parse(`${minute}:00Z`);
  const gt = useGT();
  const m = useMessages();
  const { height } = useViewportSize();
  const fontSize = useClientSettings((settings) => settings.fontSizeInterface);
  const fontScale = fontSize / DEFAULT_INTERFACE_FONT_SIZE;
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
  const totalRows = groups.reduce((count, group) => count + group.windows.length, 0);
  const notices = collectLimitNotices(presentations, m);
  const [notice] = notices;
  let rowsLeft = Math.max(
    0,
    Math.min(4, Math.floor((height / fontScale - 120 - (notice ? 64 : 0)) / 88)),
  );
  const shown = groups.flatMap((group) => {
    const windows = group.windows.slice(0, rowsLeft);
    rowsLeft -= windows.length;
    return windows.length > 0 ? [{ ...group, windows }] : [];
  });
  const hiddenCount =
    totalRows -
    shown.reduce((count, group) => count + group.windows.length, 0) +
    Math.max(0, notices.length - 1);

  return (
    <div className="w-64 max-w-[calc(100vw-2rem)] space-y-3 py-1">
      <div className="font-medium">{gt`Usage limits`}</div>
      {notice || totalRows === 0 ? (
        <p className="text-muted-foreground">
          {notice ? (
            <span className="line-clamp-3 wrap-anywhere">{notice}</span>
          ) : (
            <T>No provider on the selected environments reports subscription limits.</T>
          )}
        </p>
      ) : null}
      {shown.map((group) => (
        <div key={group.key} className="space-y-2">
          <div className="truncate font-medium">{group.label}</div>
          {group.windows.map((window) => (
            <div key={window.id} className="space-y-1">
              <div className="flex items-center justify-between gap-3">
                <span className="truncate text-muted-foreground">{window.label}</span>
                <span className="shrink-0 font-medium tabular-nums">
                  {gt`${{ remaining: window.remaining }}% left`}
                </span>
              </div>
              <div aria-hidden className="h-[3px] rounded-full bg-muted-foreground/30">
                <div
                  className="h-full rounded-full bg-foreground/80"
                  style={{ width: `${window.remaining}%` }}
                />
              </div>
              {window.reset ? (
                <div className="truncate text-muted-foreground">{window.reset}</div>
              ) : null}
            </div>
          ))}
        </div>
      ))}
      {hiddenCount > 0 ? (
        <div className="rounded-md border border-dashed border-foreground/30 px-2 py-1 text-muted-foreground">
          {gt({
            context: "additional usage limits or notices",
          })`and ${{ count: hiddenCount }} more`}
        </div>
      ) : null}
    </div>
  );
}

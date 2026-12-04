import { useNowMinute } from "../../hooks/useNowMinute";
import { ProviderDriverKind, type ServerProviderUsageWindow } from "@t3tools/contracts";
import {
  collectUsageAccountRows,
  usageRowWindowGroups,
  usageRowStatus,
  formatUsageNumber,
  type UsageAccountRow,
} from "@t3tools/client-runtime/mtalk/usage/rows";
import { paceRemainingPercent, remainingPercent } from "@t3tools/shared/usageLimits";
import { formatResetsIn } from "@t3tools/shared/usageLimitsCopy";
import { T, useGT, useLocale, useMessages } from "gt-react";
import { barColor } from "../../components/usage/UsageLimits";
import { RedactedSensitiveText } from "../../components/settings/RedactedSensitiveText";
import { Button } from "../../components/ui/button";
import { Collapsible, CollapsibleTrigger, CollapsiblePanel } from "../../components/ui/collapsible";
import { usePrimarySettings } from "../../hooks/useSettings";
import { formatRelativeTimeLabel, formatUpcomingTimestamp } from "../../timestampFormat";

const PROVIDER_NAMES = { claudeAgent: "Claude", codex: "Codex", antigravity: "Gemini" };
function ReadingAge({ checkedAt }: { readonly checkedAt: string }) {
  const gt = useGT();
  const m = useMessages();
  const minute = useNowMinute();
  const age = formatRelativeTimeLabel(checkedAt, Date.parse(`${minute}:00Z`), m);
  return gt`Checked ${{ age }}`;
}
function CompactWindow({
  window,
  color,
  now,
}: {
  readonly window: ServerProviderUsageWindow;
  readonly color: string;
  readonly now: number;
}) {
  const gt = useGT();
  const m = useMessages();
  const remaining = remainingPercent(window);
  const timeLeft = paceRemainingPercent(window, now);
  const resetsIn = formatResetsIn(window, now, m);
  const label = window.label;
  const summary =
    timeLeft === null
      ? resetsIn
        ? gt`${{ label }}: ${{ remaining }}% left, ${{ resetsIn }}`
        : gt`${{ label }}: ${{ remaining }}% left`
      : resetsIn
        ? gt`${{ label }}: ${{ remaining }}% left, ${{ timeLeft }}% of the window left, ${{ resetsIn }}`
        : gt`${{ label }}: ${{ remaining }}% left, ${{ timeLeft }}% of the window left`;
  return (
    <div className="min-w-28 flex-1 space-y-1" role="img" aria-label={summary}>
      <div className="flex items-baseline justify-between gap-2 text-2xs">
        <span className="break-words text-muted-foreground">{window.label}</span>
        <span className="shrink-0 tabular-nums">{gt`${{ remaining }}% left`}</span>
      </div>
      <div className="h-1.5 overflow-hidden rounded-full bg-muted">
        <div
          className="h-full rounded-full"
          style={{ width: `${remaining}%`, backgroundColor: color }}
        />
      </div>
      <p className="text-3xs text-muted-foreground">{resetsIn}</p>
    </div>
  );
}
function AccountRow({ row, now }: { readonly row: UsageAccountRow; readonly now: number }) {
  const gt = useGT();
  const locale = useLocale();
  const m = useMessages();
  const timestampFormat = usePrimarySettings((settings) => settings.timestampFormat);
  const clockMinute = useNowMinute();
  const rowNow = Math.max(now, Date.parse(`${clockMinute}:00Z`));
  const state = row.state;
  const email = row.driver === "antigravity" ? undefined : (state?.email ?? row.account?.email);
  const plan = row.account?.plan ?? state?.plan;
  const { accountWindows, modelWindows } = usageRowWindowGroups(row, rowNow);
  const status = usageRowStatus(row);
  const statusLabel =
    status === "off"
      ? gt`Off`
      : status === "error"
        ? gt`Error`
        : status === "unavailable"
          ? gt`Unavailable`
          : status === "attention"
            ? gt`Needs attention`
            : null;
  const color = barColor(ProviderDriverKind.make(row.driver));
  return (
    <article
      className={
        state?.disabled
          ? "border-b px-3 py-2 last:border-b-0 opacity-50"
          : "border-b px-3 py-2 last:border-b-0"
      }
    >
      <div className="grid items-center gap-3 md:grid-cols-[minmax(12rem,1fr)_minmax(0,2fr)_auto]">
        <div className="min-w-0 space-y-0.5">
          <div className="text-sm font-medium">
            {email ? (
              <RedactedSensitiveText
                value={email}
                ariaLabel={gt`Toggle account email visibility`}
                revealTooltip={gt`Click to reveal email`}
                hideTooltip={gt`Click to hide email`}
              />
            ) : (
              row.name
            )}
          </div>
          <div className="flex flex-wrap gap-x-2 text-xs text-muted-foreground">
            {plan ? <span>{plan}</span> : null}
            {state?.creditBalance ? (
              <span>{gt`${{ balance: formatUsageNumber(state.creditBalance, locale) }} credits`}</span>
            ) : null}
          </div>
          {statusLabel ? (
            <p
              className={
                status === "off"
                  ? "text-xs text-muted-foreground"
                  : "text-xs break-words text-destructive"
              }
            >
              {state?.statusMessage || statusLabel}
            </p>
          ) : null}
          <p className="text-3xs text-muted-foreground">
            {row.sourceLabel} ·{" "}
            <ReadingAge
              checkedAt={row.account?.limits.checkedAt ?? state?.observedAt ?? row.checkedAt}
            />
          </p>
        </div>
        <div className="flex min-w-0 flex-wrap gap-x-4 gap-y-2">
          {accountWindows.map((window) => (
            <CompactWindow key={window.id} window={window} color={color} now={rowNow} />
          ))}
        </div>
        {state && (state.success !== undefined || state.failed !== undefined) ? (
          <div className="text-xs text-muted-foreground tabular-nums md:text-right">
            <p>{gt`${{ requests: formatUsageNumber((state.success ?? 0) + (state.failed ?? 0), locale) }} requests`}</p>
            <p>{gt`${{ failures: formatUsageNumber(state.failed ?? 0, locale) }} failed`}</p>
          </div>
        ) : (
          <span />
        )}
      </div>
      {state?.cooldownUntil && Date.parse(state.cooldownUntil) > rowNow ? (
        <p className="mt-1 text-xs text-destructive">{gt`Cooling down until ${{ time: formatUpcomingTimestamp(state.cooldownUntil, timestampFormat, rowNow, undefined, m) }}`}</p>
      ) : null}
      {modelWindows.length ? (
        <Collapsible>
          <CollapsibleTrigger render={<Button size="micro" variant="ghost" />}>
            <T>Model limits</T>
          </CollapsibleTrigger>
          <CollapsiblePanel>
            <div className="grid gap-4 py-2 sm:grid-cols-2">
              {modelWindows.map((window) => (
                <CompactWindow key={window.id} window={window} color={color} now={rowNow} />
              ))}
            </div>
          </CollapsiblePanel>
        </Collapsible>
      ) : null}
      {state?.errorText ? (
        <Collapsible>
          <CollapsibleTrigger render={<Button size="micro" variant="ghost" />}>
            <T>Full error</T>
          </CollapsibleTrigger>
          <CollapsiblePanel>
            <pre className="py-2 text-xs select-text whitespace-pre-wrap break-words text-destructive [overflow-wrap:anywhere]">
              {state.errorText}
            </pre>
          </CollapsiblePanel>
        </Collapsible>
      ) : null}
    </article>
  );
}
export function UsageAccountRows({
  presentations,
  now,
}: {
  readonly presentations: Parameters<typeof collectUsageAccountRows>[0];
  readonly now: number;
}) {
  const rows = collectUsageAccountRows(presentations);
  return (["claudeAgent", "codex", "antigravity"] as const).map((driver) => {
    const group = rows.filter((row) => row.driver === driver);
    return group.length ? (
      <section key={driver} className="space-y-2">
        <h2 className="text-sm font-medium">{PROVIDER_NAMES[driver]}</h2>
        <div className="rounded-xl border">
          {group.map((row) => (
            <AccountRow key={row.key} row={row} now={now} />
          ))}
        </div>
      </section>
    ) : null;
  });
}

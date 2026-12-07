import type { ServerProviderUsageWindow } from "@t3tools/contracts";
import { type LimitAccount, remainingPercent } from "@t3tools/shared/usageLimits";
import { formatResetsIn } from "@t3tools/shared/usageLimitsCopy";
import { useGT, useMessages } from "gt-react";

import { cn } from "../../lib/utils";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { providerClients } from "../settings/providerDriverMeta";

function quotaBarTone(left: number): {
  readonly bar: string;
  readonly text: string;
} {
  if (left <= 20) return { bar: "bg-destructive", text: "text-destructive" };
  if (left <= 50) return { bar: "bg-warning", text: "text-warning" };
  return { bar: "bg-success", text: "text-success" };
}

type AccountStatus = "ready" | "low" | "exhausted";

function accountStatus(account: LimitAccount): AccountStatus {
  const percents = account.limits.windows.map((window) => remainingPercent(window));
  if (percents.length === 0) return "ready";
  const min = Math.min(...percents);
  if (min <= 0) return "exhausted";
  if (min <= 20) return "low";
  return "ready";
}

interface ModelGroupRow {
  readonly key: "gemini" | "third-party" | "other" | "default";
  readonly weekly: ServerProviderUsageWindow | null;
  readonly shortWindow: ServerProviderUsageWindow | null;
  readonly others: readonly ServerProviderUsageWindow[];
}

function groupAccountWindows(
  windows: readonly ServerProviderUsageWindow[],
): readonly ModelGroupRow[] {
  const hasAntigravityGroups = windows.some(
    (window) => window.id.startsWith("gemini-") || window.id.startsWith("third-party-"),
  );
  if (hasAntigravityGroups) {
    const geminiWindows = windows.filter((window) => window.id.startsWith("gemini-"));
    const thirdPartyWindows = windows.filter((window) => window.id.startsWith("third-party-"));
    const otherWindows = windows.filter(
      (window) => !window.id.startsWith("gemini-") && !window.id.startsWith("third-party-"),
    );
    const rows: ModelGroupRow[] = [];
    if (geminiWindows.length > 0) {
      rows.push({
        key: "gemini",
        weekly: geminiWindows.find((window) => window.kind === "weekly") ?? null,
        shortWindow: geminiWindows.find((window) => window.kind === "session") ?? null,
        others: geminiWindows.filter(
          (window) => window.kind !== "weekly" && window.kind !== "session",
        ),
      });
    }
    if (thirdPartyWindows.length > 0) {
      rows.push({
        key: "third-party",
        weekly: thirdPartyWindows.find((window) => window.kind === "weekly") ?? null,
        shortWindow: thirdPartyWindows.find((window) => window.kind === "session") ?? null,
        others: thirdPartyWindows.filter(
          (window) => window.kind !== "weekly" && window.kind !== "session",
        ),
      });
    }
    if (otherWindows.length > 0) {
      rows.push({
        key: "other",
        weekly: otherWindows.find((window) => window.kind === "weekly") ?? null,
        shortWindow: otherWindows.find((window) => window.kind === "session") ?? null,
        others: otherWindows.filter(
          (window) => window.kind !== "weekly" && window.kind !== "session",
        ),
      });
    }
    return rows;
  }

  const weekly = windows.find((window) => window.kind === "weekly") ?? null;
  const shortWindow = windows.find((window) => window.kind === "session") ?? null;
  const others = windows.filter((window) => window !== weekly && window !== shortWindow);
  return [
    {
      key: "default",
      weekly,
      shortWindow,
      others,
    },
  ];
}

function accountDisplayLabel(account: LimitAccount): string {
  return (
    account.displayName ??
    account.email ??
    providerClients.get(account.driver)?.label ??
    String(account.driver)
  );
}

function QuotaMeter({
  label,
  window,
  now,
}: {
  readonly label: string;
  readonly window: ServerProviderUsageWindow;
  readonly now: number;
}) {
  const m = useMessages();
  const left = remainingPercent(window);
  const tone = quotaBarTone(left);
  const resetsIn = formatResetsIn(window, now, m);
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <div className="flex items-baseline justify-between gap-2 text-xs">
        <span className="truncate text-muted-foreground">{label}</span>
        <span className={cn("shrink-0 font-semibold tabular-nums", tone.text)}>{left}%</span>
      </div>
      <div className="h-2 w-full overflow-hidden rounded-full bg-muted/60">
        {left > 0 ? (
          <div
            className={cn("h-full rounded-full transition-[width]", tone.bar)}
            style={{ width: `${left}%` }}
          />
        ) : null}
      </div>
      <div className="flex items-center justify-between text-2xs text-muted-foreground tabular-nums">
        <span>{resetsIn ?? "-"}</span>
      </div>
    </div>
  );
}

function BestAccountSummary({ accounts }: { readonly accounts: readonly LimitAccount[] }) {
  const gt = useGT();
  const antigravityAccounts = accounts.filter((account) => account.driver === "antigravity");
  if (antigravityAccounts.length < 2) return null;

  const pickBest = (prefix: "gemini-" | "third-party-") => {
    let best: {
      readonly account: LimitAccount;
      readonly weekly: number;
      readonly fiveHour: number;
      readonly score: number;
    } | null = null;
    for (const account of antigravityAccounts) {
      const weeklyWindow = account.limits.windows.find((window) => window.id === `${prefix}weekly`);
      const shortWindow = account.limits.windows.find((window) => window.id === `${prefix}5h`);
      if (!weeklyWindow && !shortWindow) continue;
      const weekly = weeklyWindow ? remainingPercent(weeklyWindow) : 100;
      const fiveHour = shortWindow ? remainingPercent(shortWindow) : 100;
      const score = Math.min(weekly, fiveHour);
      if (!best || score > best.score || (score === best.score && weekly > best.weekly)) {
        best = { account, weekly, fiveHour, score };
      }
    }
    return best;
  };

  const bestGemini = pickBest("gemini-");
  const bestThirdParty = pickBest("third-party-");
  if (!bestGemini && !bestThirdParty) return null;

  return (
    <div className="grid gap-3 sm:grid-cols-2">
      {bestGemini ? (
        <div className="rounded-xl border border-border/70 bg-card/40 px-4 py-3">
          <div className="flex items-center justify-between gap-2">
            <span className="text-2xs font-medium tracking-wider text-muted-foreground uppercase">
              {gt("Best Gemini")}
            </span>
            <span
              className={cn(
                "rounded-full border px-2 py-0.5 text-xs font-semibold tabular-nums",
                quotaBarTone(bestGemini.score).text,
                bestGemini.score <= 20
                  ? "border-destructive/40 bg-destructive/10"
                  : bestGemini.score <= 50
                    ? "border-warning/40 bg-warning/10"
                    : "border-success/40 bg-success/10",
              )}
            >
              {bestGemini.score}%
            </span>
          </div>
          <p className="mt-1 truncate text-sm font-medium text-foreground">
            {accountDisplayLabel(bestGemini.account)}
          </p>
          <p className="mt-0.5 text-xs text-muted-foreground tabular-nums">
            {gt("{weekly}% wk · {fiveHour}% 5h", {
              weekly: bestGemini.weekly,
              fiveHour: bestGemini.fiveHour,
            })}
          </p>
        </div>
      ) : null}
      {bestThirdParty ? (
        <div className="rounded-xl border border-border/70 bg-card/40 px-4 py-3">
          <div className="flex items-center justify-between gap-2">
            <span className="text-2xs font-medium tracking-wider text-muted-foreground uppercase">
              {gt("Best Claude / GPT")}
            </span>
            <span
              className={cn(
                "rounded-full border px-2 py-0.5 text-xs font-semibold tabular-nums",
                quotaBarTone(bestThirdParty.score).text,
                bestThirdParty.score <= 20
                  ? "border-destructive/40 bg-destructive/10"
                  : bestThirdParty.score <= 50
                    ? "border-warning/40 bg-warning/10"
                    : "border-success/40 bg-success/10",
              )}
            >
              {bestThirdParty.score}%
            </span>
          </div>
          <p className="mt-1 truncate text-sm font-medium text-foreground">
            {accountDisplayLabel(bestThirdParty.account)}
          </p>
          <p className="mt-0.5 text-xs text-muted-foreground tabular-nums">
            {gt("{weekly}% wk · {fiveHour}% 5h", {
              weekly: bestThirdParty.weekly,
              fiveHour: bestThirdParty.fiveHour,
            })}
          </p>
        </div>
      ) : null}
    </div>
  );
}

export function UsageLimitsAccountCards({
  accounts,
  now,
}: {
  readonly accounts: readonly LimitAccount[];
  readonly now: number;
}) {
  const gt = useGT();
  const statusRank: Record<AccountStatus, number> = { ready: 0, low: 1, exhausted: 2 };
  const sorted = [...accounts].toSorted((left, right) => {
    const rankDiff = statusRank[accountStatus(left)] - statusRank[accountStatus(right)];
    if (rankDiff !== 0) return rankDiff;
    const leftMin = Math.min(...left.limits.windows.map((window) => remainingPercent(window)), 100);
    const rightMin = Math.min(
      ...right.limits.windows.map((window) => remainingPercent(window)),
      100,
    );
    return (
      rightMin - leftMin || accountDisplayLabel(left).localeCompare(accountDisplayLabel(right))
    );
  });

  return (
    <div className="flex flex-col gap-4">
      <BestAccountSummary accounts={sorted} />
      {sorted.map((account) => {
        const status = accountStatus(account);
        const groups = groupAccountWindows(account.limits.windows);
        const label = accountDisplayLabel(account);
        return (
          <section
            key={account.key}
            className={cn(
              "flex flex-col gap-3 rounded-xl border bg-card/30 p-4",
              status === "exhausted"
                ? "border-destructive/30"
                : status === "low"
                  ? "border-warning/30"
                  : "border-success/25",
            )}
          >
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2">
                <ProviderInstanceIcon
                  driverKind={account.driver}
                  displayName={label}
                  accentColor={account.accentColor}
                  showBadge={Boolean(account.displayName)}
                  indicatorBackground="var(--background)"
                  className="size-5 shrink-0"
                  iconClassName="size-4 text-foreground/80"
                />
                <h2 className="truncate text-sm font-semibold text-foreground">{label}</h2>
                {account.email && account.displayName ? (
                  <span className="truncate text-xs text-muted-foreground">{account.email}</span>
                ) : null}
              </div>
              <span
                className={cn(
                  "rounded-md border px-2 py-0.5 text-2xs font-semibold tracking-wide uppercase",
                  status === "exhausted"
                    ? "border-destructive/40 bg-destructive/15 text-destructive"
                    : status === "low"
                      ? "border-warning/40 bg-warning/15 text-warning"
                      : "border-success/40 bg-success/15 text-success",
                )}
              >
                {status === "exhausted"
                  ? gt("Exhausted")
                  : status === "low"
                    ? gt("Low")
                    : gt("Ready")}
              </span>
            </div>

            <div className="flex flex-col gap-3">
              {groups.map((group) => (
                <div
                  key={group.key}
                  className="flex flex-col gap-2 rounded-lg border border-border/50 bg-background/40 p-3"
                >
                  {group.key !== "default" ? (
                    <div className="text-xs font-medium text-foreground/90">
                      {group.key === "gemini"
                        ? gt("Gemini Models")
                        : group.key === "third-party"
                          ? gt("Claude & GPT Models")
                          : gt("Other Limits")}
                    </div>
                  ) : null}
                  {group.weekly || group.shortWindow ? (
                    <div className="grid gap-4 sm:grid-cols-2">
                      {group.weekly ? (
                        <QuotaMeter label={gt("Weekly")} window={group.weekly} now={now} />
                      ) : null}
                      {group.shortWindow ? (
                        <QuotaMeter label={gt("5-Hour")} window={group.shortWindow} now={now} />
                      ) : null}
                    </div>
                  ) : null}
                  {group.others.length > 0 ? (
                    <div className="grid gap-4 sm:grid-cols-2">
                      {group.others.map((window) => (
                        <QuotaMeter
                          key={window.id}
                          label={window.label}
                          window={window}
                          now={now}
                        />
                      ))}
                    </div>
                  ) : null}
                </div>
              ))}
            </div>
          </section>
        );
      })}
    </div>
  );
}

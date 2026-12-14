import type {
  EnvironmentId,
  ProviderConsumeResetCreditInput,
  ProviderInstanceId,
  ServerProviderResetCredits,
  ServerProviderUsageLimits,
  ServerProviderUsageWindow,
} from "@t3tools/contracts";
import { mFallback, msg, plural, part, type Msg } from "gt-i18n";
import type { M } from "gt-i18n";

import {
  collectExternalUsageLinks as collectExternalUsageLinksWith,
  cursorUsageWindowDetails as cursorUsageWindowDetailsBase,
  type LimitAccount,
  type LimitPool,
  type LimitPoolWindow,
  type LimitPresentations,
  type LimitReading,
  type PaceForecast,
  providersWithLimits,
  remainingPercent,
  type ResetCreditChoice,
  resetCountdown,
  usageLimitDisplayPercent,
  unshownFailedHubAccounts,
} from "./usageLimits.ts";

import {
  usageLimitLedger,
  usageLimitRows,
  type LedgerCell,
  type LedgerColumn,
  type LedgerRow,
} from "./usageLimitLedger.ts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

const CURSOR_USAGE_WINDOW_COPY: Readonly<
  Record<string, { readonly label: string | Msg; readonly description: string }>
> = {
  totalPercentUsed: {
    label: msg({ context: "usage limit covering the whole plan" })`Overall`,
    description: msg("All usage on your plan this billing cycle."),
  },
  autoPercentUsed: {
    label: msg("Cursor Models"),
    description: msg("Grok, Composer, and Auto use this allowance."),
  },
  apiPercentUsed: {
    label: msg("Other Models"),
    description: msg("Usage allowance for third-party models such as Claude, GPT, and Gemini."),
  },
};

/** @public */
export function cursorUsageWindowDetails(id: string, pool: LimitPool, resolve: M = mFallback) {
  const details = cursorUsageWindowDetailsBase(id, pool);
  const copy = CURSOR_USAGE_WINDOW_COPY[id];
  if (!details || !copy) return details;
  return {
    ...details,
    label: details.label === null ? null : resolve(copy.label),
    description: details.description === undefined ? undefined : resolve(copy.description),
  };
}

/** @public */
export function collectExternalUsageLinks(
  presentations: LimitPresentations,
  resolve: M = mFallback,
) {
  return collectExternalUsageLinksWith(presentations, (provider, environment) =>
    resolve(msg`${{ provider }} on ${{ environment }}`),
  );
}

/** @public */
export function limitsNotice(
  limits: ServerProviderUsageLimits,
  resolve: M = mFallback,
): string | null {
  if (limits.needsUsageAccess) {
    return resolve(msg("Allow usage access to show this agent's limits."));
  }
  if (limits.unavailable?.reason === "unsupported") {
    return limits.unavailable.message ?? resolve(msg("This account has no subscription limits."));
  }
  if (limits.unavailable?.reason === "probeFailed") {
    return limits.unavailable.message ?? resolve(msg("Could not read limits."));
  }
  return limits.windows.length === 0 ? resolve(msg("No limits reported.")) : null;
}

/** @public */
export function collectLimitNotices(
  presentations: LimitPresentations,
  resolve: M = mFallback,
  revealEmails = false,
  accessPrompts: readonly {
    readonly environmentId: EnvironmentId;
    readonly instanceId: ProviderInstanceId;
  }[] = [],
): readonly string[] {
  const label = (environmentLabel: string, subject: string) =>
    presentations.size > 1 ? `${environmentLabel} · ${subject}` : subject;
  const notices = new Set<string>();
  // A failed hub read needs no notice when another report already shows the account's row.
  const failedAccounts = unshownFailedHubAccounts(presentations);
  for (const [environmentId, presentation] of presentations) {
    const environmentLabel = presentation.entry.target.label;
    for (const provider of providersWithLimits(presentation.serverConfig?.providers ?? [])) {
      const limits = provider.usageLimits;
      if (
        limits?.needsUsageAccess &&
        accessPrompts.some(
          (prompt) =>
            prompt.environmentId === environmentId && prompt.instanceId === provider.instanceId,
        )
      )
        continue;
      // A bare unsupported means the account has no limits; an external usage link shows its message.
      if (
        limits?.unavailable?.reason === "unsupported" &&
        (!limits.unavailable.message || limits.externalUsage)
      ) {
        continue;
      }
      const notice = limits ? limitsNotice(limits, resolve) : null;
      const name = provider.displayName?.trim() || String(provider.driver);
      if (notice) notices.add(`${label(environmentLabel, name)}: ${notice}`);
    }
    for (const source of presentation.serverConfig?.usageLimitSources ?? []) {
      if (source.error) {
        notices.add(`${label(environmentLabel, source.label)}: ${source.error}`);
      } else if (source.accounts.length === 0 && source.unreadProviders?.length) {
        notices.add(
          resolve(
            msg`${{ source: label(environmentLabel, source.label) }}: No Codex, Claude, or Grok accounts. Skipped ${{ providers: source.unreadProviders.join(", ") }}.`,
          ),
        );
      } else if (
        (source.kind === "http" ? (source.quotaAccounts?.length ?? 0) : source.accounts.length) ===
        0
      ) {
        notices.add(
          resolve(msg`${{ source: label(environmentLabel, source.label) }}: No accounts reported.`),
        );
      }
      if (!failedAccounts.size) continue;
      const failures = source.accounts.flatMap((account) => {
        const displayName = failedAccounts.get(account);
        if (displayName === undefined) return [];
        const key = `${account.driver}:${account.id}:${account.workspaceId ?? ""}`;
        return [{ key, displayName, email: account.email, limits: account.usageLimits }];
      });
      const names = ledgerAccountNames(failures, revealEmails, resolve);
      for (const { key, limits } of failures) {
        const notice = limitsNotice(limits, resolve);
        notices.add(`${label(environmentLabel, source.label)} · ${names.get(key)}: ${notice}`);
      }
    }
  }
  return [...notices];
}

/** @public */
export function formatDuration(ms: number, resolve: M = mFallback): string {
  const remaining = Math.max(0, ms);
  const days = Math.floor(remaining / DAY);
  const hours = Math.floor((remaining % DAY) / HOUR);
  const minutes = Math.floor((remaining % HOUR) / MINUTE);
  if (days > 0) return resolve(msg`${{ days }}d ${{ hours }}h`);
  if (hours > 0) return resolve(msg`${{ hours }}h ${{ minutes }}m`);
  // Time still left under a minute counts as a minute, so a countdown never reads "0m" early.
  return resolve(msg`${{ minutes: remaining > 0 ? Math.max(1, minutes) : 0 }}m`);
}

/**
 * "2% in deficit · Runs out in 4d 12h", "33% in reserve · Lasts until reset", or "On pace".
 * @public
 */
export function formatPaceForecast(forecast: PaceForecast, resolve: M = mFallback): string {
  const delta = Math.round(Math.abs(forecast.deltaPercent));
  const pace =
    forecast.pace === "on"
      ? resolve(msg("On pace"))
      : forecast.pace === "ahead"
        ? resolve(msg({ context: "usage spent ahead of even pace" })`${{ delta }}% in deficit`)
        : resolve(msg({ context: "usage left beyond even pace" })`${{ delta }}% in reserve`);
  const { runsOutInMs } = forecast;
  // Rounds up to a minute so quota still left never reads as spent.
  const duration = runsOutInMs ? formatDuration(Math.max(runsOutInMs, MINUTE), resolve) : "";
  const outlook = forecast.lastsUntilReset
    ? resolve(msg("Lasts until reset"))
    : runsOutInMs === null
      ? null
      : runsOutInMs === 0
        ? resolve(msg("Runs out now"))
        : resolve(msg`Runs out in ${{ duration }}`);
  return outlook === null ? pace : `${pace} · ${outlook}`;
}

/** @public */
export function resetCreditChoices(
  credits: ServerProviderResetCredits,
  input: ProviderConsumeResetCreditInput,
  now: number,
  compact = false,
  resolve: M = mFallback,
): ReadonlyArray<ResetCreditChoice> {
  const expiresIn = (at: string | undefined) =>
    at ? formatDuration(Date.parse(at) - now, resolve) : null;
  if (credits.options && "instanceId" in input) {
    return credits.options.map((option) => {
      const expires = expiresIn(option.expiresAt);
      const values = { label: option.label, count: option.availableCount };
      return {
        key: option.creditId,
        summary: expires
          ? resolve(
              msg`${{ label: values.label }} · ${{ count: values.count }} left · expires in ${{ expires }}`,
            )
          : resolve(msg`${{ label: values.label }} · ${{ count: values.count }} left`),
        actionLabel: resolve(msg({ context: "button that redeems a reset credit" })`Use`),
        confirmDescription: resolve(
          msg`${{ label: option.label }}: ${{ description: option.description }} This cannot be undone.`,
        ),
        availableCount: option.availableCount,
        input: { ...input, creditId: option.creditId },
      };
    });
  }
  const count = credits.availableCount;
  const expires = expiresIn(credits.nextExpiresAt);
  return [
    {
      key: "next",
      summary:
        count === 0
          ? resolve(msg("No reset credits banked"))
          : compact
            ? expires
              ? resolve(msg`${{ count }} banked · expires in ${{ expires }}`)
              : resolve(msg`${{ count }} banked`)
            : expires
              ? resolve(
                  msg`${plural(
                    { count },
                    {
                      one: part`${{ count }} reset credit banked · next expires in ${{ expires }}`,
                      other: part`${{ count }} reset credits banked · next expires in ${{ expires }}`,
                    },
                  )}`,
                )
              : resolve(
                  msg`${plural(
                    { count },
                    {
                      one: part`${{ count }} reset credit banked`,
                      other: part`${{ count }} reset credits banked`,
                    },
                  )}`,
                ),
      actionLabel: resolve(msg("Use reset")),
      confirmDescription: resolve(
        msg(
          "This redeems one credit on your account and clears the current rate-limit windows. It cannot be undone.",
        ),
      ),
      availableCount: count,
      input,
    },
  ];
}

/**
 * `full` reads "resets in 2h 5m", `in` reads "in 2h 5m", `refill` reads "↻ 2h 5m".
 * @public
 */
export function formatResetsIn(
  window: ServerProviderUsageWindow,
  now: number,
  resolve: M = mFallback,
  style: "full" | "in" | "refill" = "full",
): string | null {
  const countdown = resetCountdown(window, now);
  if (countdown === null) return null;
  if (countdown.kind === "now") return resolve(msg("resets now"));
  if (countdown.kind === "momentarily") return resolve(msg("Resets momentarily"));
  const duration = formatDuration(countdown.ms, resolve);
  if (style === "in") {
    return resolve(msg({ context: "time until a usage window resets" })`in ${{ duration }}`);
  }
  if (style === "refill") return resolve(msg`↻ ${{ duration }}`);
  return resolve(msg`resets in ${{ duration }}`);
}

function maskedEmail(email: string, distinguish = false) {
  const [local, domain] = email.split("@");
  if (!local || !domain) return "••••••";
  const suffix = distinguish && local.length > 4 ? local.slice(-1) : "";
  return `${local.slice(0, local.length > 3 ? 2 : 1)}•••${suffix}@${domain[0]}•••`;
}

export function ledgerSourceLabel(label: string) {
  return label.replace(/\S+@\S+/g, (email) => maskedEmail(email));
}

type AccountIdentity = Pick<LimitAccount, "key" | "displayName" | "email">;

function ledgerAccountNames(
  accounts: readonly AccountIdentity[],
  reveal: boolean,
  resolve: M = mFallback,
) {
  const displayName = (account: AccountIdentity) => {
    const name = account.displayName?.trim();
    if (reveal && account.email) return account.email;
    if (name && !name.includes("@")) return name;
    const email = account.email ?? name;
    if (!email) return resolve(msg({ context: "fallback account name" })`Account`);
    return reveal ? email : maskedEmail(email);
  };
  // Equal masks need stable labels even when refreshes reorder the accounts by reset time.
  const groups = new Map<string, AccountIdentity[]>();
  for (const account of accounts) {
    const label = displayName(account);
    const group = groups.get(label);
    if (group) group.push(account);
    else groups.set(label, [account]);
  }
  const names = new Map<string, string>();
  for (const [label, group] of groups) {
    group.sort(
      (a, b) => (a.email ?? "").localeCompare(b.email ?? "") || a.key.localeCompare(b.key),
    );
    const distinguish = !reveal && group.some((account) => account.email !== group[0]?.email);
    group.forEach((account, index) => {
      const hint = distinguish && account.email ? maskedEmail(account.email, true) : label;
      names.set(account.key, group.length === 1 ? label : `${hint} · ${index + 1}`);
    });
  }
  return names;
}

function ledgerWindowLabel(
  window: Pick<ServerProviderUsageWindow, "id" | "label" | "kind" | "windowDurationMins">,
  resolve: M = mFallback,
) {
  if (
    window.id === "five_hour" ||
    (window.kind === "session" && window.label === "Session" && window.windowDurationMins === 300)
  ) {
    return resolve(msg`${{ hours: 5 }}h`);
  }
  if (window.label === "Weekly") return resolve(msg("Weekly"));
  if (window.label === "Session") return resolve(msg("Session"));
  if (window.label === "Monthly") return resolve(msg("Monthly"));
  return window.id.startsWith("seven_day_") ? window.label.replace(/^Weekly · /, "") : window.label;
}

function ledgerWindowCopy(window: LimitPoolWindow, pool: LimitPool, resolve: M) {
  const details =
    pool.driver === "cursor" ? cursorUsageWindowDetails(window.id, pool, resolve) : null;
  return {
    label: details?.label ?? ledgerWindowLabel(window.members[0]!.reported, resolve),
    description: details?.description,
  };
}

export function ledgerTable(pool: LimitPool, now: number, resolve: M = mFallback) {
  const { rows, windows } = usageLimitRows(pool, now);
  return {
    rows,
    fields: windows.map((window, index) => ({
      window,
      index,
      ...ledgerWindowCopy(window, pool, resolve),
    })),
    names: ledgerAccountNames(pool.accounts, false, resolve),
  };
}

export function ledgerDisplay(
  pool: LimitPool,
  now: number,
  reveal: boolean,
  resolve: M = mFallback,
) {
  const { columns, rows, next, ready } = usageLimitLedger(pool, now);
  const fields = columns.map((column) => ({
    ...column,
    ...ledgerWindowCopy(column.window, pool, resolve),
  }));
  const names = ledgerAccountNames(pool.accounts, reveal, resolve);
  const scheduled = fields.filter((field) => field.steps.length > 0);
  return {
    rows,
    fields,
    names,
    ready,
    scheduled,
    next: next && fields[next.index],
    summary: resolve(msg`${{ ready }} of ${{ total: rows.length }} ready now`),
  };
}

export function ledgerStatus(row: LedgerRow, resolve: M = mFallback) {
  switch (row.status) {
    case "stale":
      return resolve(msg("Refresh needed"));
    case "unknown":
      return resolve(msg("Incomplete reading"));
    case "partial":
      return resolve(msg("Some models available"));
    case "blocked": {
      const limit = ledgerWindowLabel(row.empty[0]!, resolve);
      return resolve(msg`${{ limit }} limit reached`);
    }
    case "ready":
      return resolve(msg("Ready now"));
  }
}

export function ledgerBalance(cell: LedgerCell, showUsed: boolean, resolve: M = mFallback) {
  if (cell.locked) {
    const held = resolve(msg`${{ percent: cell.remaining }}% locked`);
    return showUsed ? `${resolve(msg`${{ used: 100 - cell.remaining }}% used`)} · ${held}` : held;
  }
  return showUsed
    ? resolve(msg`${{ used: 100 - cell.remaining }}% used`)
    : resolve(msg`${{ remaining: cell.remaining }}% left`);
}

export function ledgerCountdown(at: number | null, now: number, resolve: M = mFallback) {
  if (at === null || !Number.isFinite(at)) return resolve(msg("Reset time unknown"));
  if (at <= now) return resolve(msg("Refresh needed"));
  if (at - now < MINUTE)
    return resolve(
      msg({
        context: "time until a usage window resets",
      })`in ${{ duration: "<" + formatDuration(MINUTE, resolve) }}`,
    );
  return resolve(
    msg({
      context: "time until a usage window resets",
    })`in ${{ duration: formatDuration(at - now, resolve) }}`,
  );
}

export function ledgerTotal(
  column: LedgerColumn,
  accounts: number,
  showUsed: boolean,
  resolve: M = mFallback,
) {
  const { current, remaining, used, locked, weighted, scoped, ready, blocked } = column;
  if (scoped && current) {
    const access = resolve(msg`${{ ready }} ready · ${{ blocked }} blocked`);
    const coverage = resolve(msg`${{ current }} of ${{ accounts }} reporting`);
    return {
      label: access,
      detail: showUsed ? `${resolve(msg`${{ used }}% used`)} · ${coverage}` : coverage,
      compact: resolve(msg`${{ ready }}/${{ accounts }} ready`),
    };
  }
  const coverage =
    current < accounts ? resolve(msg`${{ current }} of ${{ accounts }} current`) : null;
  const balance = showUsed ? used : remaining;
  const label =
    balance === null
      ? null
      : showUsed
        ? resolve(msg`${{ used: balance }}% used`)
        : locked
          ? resolve(msg`${{ percent: balance }}% available`)
          : resolve(msg`${{ remaining: balance }}% left`);
  const detail = [
    coverage ? label : null,
    !coverage &&
      !showUsed &&
      accounts > 1 &&
      (weighted
        ? resolve(
            msg`${{ amount: column.equivalent }} of ${{ capacity: column.capacity }} ${{ plan: column.window.members[0]!.account.driver === "codex" ? "Plus" : "Pro" }} equivalents`,
          )
        : resolve(msg`${{ amount: column.equivalent }}× a full account`)),
    locked ? resolve(msg`${{ percent: locked }}% locked`) : null,
    weighted && (showUsed || coverage) ? resolve(msg("Weighted by plan")) : null,
  ]
    .filter(Boolean)
    .join(" · ");
  return {
    label: coverage ?? label,
    detail,
    compact: coverage ? resolve(msg`${{ current }}/${{ accounts }} current`) : `${balance}%`,
  };
}

export function ledgerMachineValues(
  reading: LimitReading,
  showUsed: boolean,
  resolve: M = mFallback,
) {
  return reading.windows
    .map((window) => {
      const value = usageLimitDisplayPercent(remainingPercent(window), showUsed);
      return `${ledgerWindowLabel(window, resolve)} ${value}%`;
    })
    .join(" · ");
}

export function ledgerCellTimes(
  cell: LedgerCell,
  time: (at: number | null) => string,
  resolve: M = mFallback,
) {
  if (cell.stale) return [resolve(msg("Last reported"))] as const;
  if (!cell.locked) return [time(cell.at)] as const;
  const unlock = Number.isFinite(cell.unlock)
    ? resolve(msg`Unlocks ${{ time: time(cell.unlock) }}`)
    : resolve(msg("Unlock time unknown"));
  if (cell.at === null && cell.window.usedPercent === 0) return [unlock] as const;
  const refill = cell.at === null ? time(null) : resolve(msg`Refills ${{ time: time(cell.at) }}`);
  return [unlock, refill] as const;
}

export function ledgerLines(
  row: LedgerRow,
  fields: ReturnType<typeof ledgerDisplay>["fields"],
  now: number,
  used: boolean,
  clock: boolean,
  resolve: M = mFallback,
) {
  const dateTime = clock
    ? new Intl.DateTimeFormat(undefined, {
        month: "short",
        day: "numeric",
        hour: "numeric",
        minute: "2-digit",
      })
    : null;
  const time = (at: number | null) =>
    dateTime && at !== null && at > now && Number.isFinite(at)
      ? dateTime.format(at)
      : ledgerCountdown(at, now, resolve);
  return fields.map(({ window, label, index }) => {
    const cell = row.cells[index];
    if (!cell)
      return {
        key: window.id,
        label,
        balance:
          window.kind === "monthly" && row.account.limits.zeroSpendCap
            ? resolve(msg("$0 cap"))
            : resolve(msg("Not reported")),
      };
    const flag = cell.late
      ? resolve(msg("Reset later than usual"))
      : cell.stale || cell.locked
        ? null
        : cell.low
          ? resolve(msg("Low"))
          : cell.overPace
            ? resolve(msg("Over pace"))
            : null;
    return {
      key: window.id,
      label,
      cell,
      flag,
      balance: ledgerBalance(cell, used, resolve),
      stamp: ledgerCellTimes(cell, time, resolve).join(" · "),
      fill: usageLimitDisplayPercent(cell.remaining, used),
      tick: cell.timeLeft === null ? null : usageLimitDisplayPercent(cell.timeLeft, used),
    };
  });
}

export function ledgerScheduleLines(
  column: LedgerColumn,
  names: ReadonlyMap<string, string>,
  showUsed: boolean,
  resolve: M = mFallback,
) {
  return column.steps.map((step) => {
    const delta =
      step.after === null
        ? resolve(msg("Incomplete reading"))
        : showUsed
          ? resolve(msg`${{ used: step.used }}% used`)
          : `${step.before}% → ${step.after}%`;
    const changes = step.changes.map((change) => {
      const balance = change.unlocked
        ? `${resolve(msg("Unlocks"))} ${change.after}%`
        : `${usageLimitDisplayPercent(change.before, showUsed)}% → ${usageLimitDisplayPercent(change.after, showUsed)}%`;
      return [names.get(change.account.key), balance, change.locked && resolve(msg("Locked"))]
        .filter(Boolean)
        .join(" · ");
    });
    return {
      at: step.at,
      delta,
      changes,
      ready: resolve(msg`${{ ready: step.ready }}/${{ accounts: column.total }} ready`),
    };
  });
}

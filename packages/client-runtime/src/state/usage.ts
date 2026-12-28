import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  UsageProviderKind,
  type UsageModelFilter,
  type UsageSummary,
  type UsageSummaryInput,
} from "@t3tools/contracts/usage";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import type * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProviderResetCredits } from "@t3tools/contracts/providerUsageLimits";
import type { ServerConfig } from "@t3tools/contracts/server";
import type { ResetCreditReminder } from "@t3tools/contracts/settings";
import {
  collectLimitAccounts,
  collectProviderUsageLimits,
  instanceHubs,
  type LimitAccount,
  limitsNotice,
} from "@t3tools/shared/usageLimits";
import { formatDuration } from "@t3tools/shared/usageLimitsCopy";
import { mSource, msg, part, plural } from "gt-i18n";
import type { M } from "gt-i18n";

import { errorDisplayMessage } from "../errors/translatable.ts";
import { providerNames } from "../providerSignIn.ts";
import { EnvironmentRpcUnavailableError } from "../rpc/client.ts";
import type { EnvironmentPresentation } from "../connection/presentation.ts";
import { executeAtomQuery, runAtomCommand, squashAtomCommandFailure } from "./runtime.ts";
import type { createServerEnvironmentAtoms } from "./server.ts";

const isEnvironmentRpcUnavailable = Schema.is(EnvironmentRpcUnavailableError);

/** The Usage tab asks each environment with that environment's configured model filter. */
export function usageSummaryInput(
  input: UsageSummaryInput,
  modelFilter: UsageModelFilter | undefined,
): UsageSummaryInput {
  return modelFilter === undefined ? input : { ...input, modelFilter };
}

export function withoutUsageProviders<E extends { readonly summary: UsageSummary | null }>(
  environments: readonly E[],
  hiddenProviders: ReadonlySet<UsageProviderKind>,
): readonly E[] {
  if (hiddenProviders.size === 0) return environments;
  return environments.map((environment) =>
    environment.summary === null
      ? environment
      : {
          ...environment,
          summary: {
            ...environment.summary,
            buckets: environment.summary.buckets.filter(
              (bucket) => !hiddenProviders.has(bucket.provider),
            ),
            sources: environment.summary.sources.filter(
              (source) => !hiddenProviders.has(source.fingerprint.provider),
            ),
          },
        },
  );
}

export function toggleUsageProvider(
  hidden: ReadonlySet<UsageProviderKind>,
  provider: UsageProviderKind | null,
) {
  if (provider === null) return new Set(hidden.size === 0 ? UsageProviderKind.literals : []);
  const next = new Set(hidden);
  if (next.has(provider)) next.delete(provider);
  else next.add(provider);
  return next;
}

/** The server's reason a reset credit could not be used, or a generic line when it gave none. */
export function resetCreditFailureText(
  result: { readonly cause: Cause.Cause<unknown> },
  resolve: M = mSource,
): string {
  // Squashing an interrupt-only cause invents Effect's own "All fibers interrupted" text.
  const failed = Cause.hasFails(result.cause) || Cause.hasDies(result.cause);
  return (
    (failed ? errorDisplayMessage(squashAtomCommandFailure(result), resolve) : null) ??
    resolve(msg("Could not use the reset credit."))
  );
}

/** One key per environment selection; JSON keeps an id containing a comma whole. */
export function environmentIdsKey(environmentIds: Iterable<EnvironmentId>): string {
  const sorted = [...environmentIds].sort();
  return sorted.length === 0 ? "" : JSON.stringify(sorted);
}

const limitsRefreshAfter = new Map<EnvironmentId, number>();
const limitsRefreshes = new Map<
  EnvironmentId,
  { readonly done: Promise<unknown>; readonly automatic: boolean }
>();

export async function refreshUsageLimits<A>(
  environmentId: EnvironmentId,
  refresh: () => Promise<A>,
  automatic = false,
): Promise<A | undefined> {
  const pending = limitsRefreshes.get(environmentId);
  if (pending !== undefined && (automatic || !pending.automatic)) {
    return automatic ? undefined : ((await pending.done) as A);
  }
  const refreshAfter = limitsRefreshAfter.get(environmentId) ?? 0;
  // oxlint-disable-next-line effecttsgo/global-date -- plain async function that throttles automatic refreshes against a wall-clock cooldown
  if (automatic && Date.now() < refreshAfter) return;
  // A manual refresh asks providers to read again, so it runs after an automatic one, not with it.
  const entry = {
    done: (pending?.done.catch(() => undefined) ?? Promise.resolve()).then(refresh),
    automatic,
  };
  limitsRefreshes.set(environmentId, entry);
  try {
    return await entry.done;
  } finally {
    if (limitsRefreshes.get(environmentId) === entry) limitsRefreshes.delete(environmentId);
    // oxlint-disable-next-line effecttsgo/global-date -- plain async function that stamps the next allowed automatic refresh
    limitsRefreshAfter.set(environmentId, Date.now() + 5 * 60_000);
  }
}

/**
 * Rescans the window in each environment after asking it for new rates. Reads of that window
 * wait for the rates, so a view mounted meanwhile neither asks early nor reuses a recent scan.
 */
export async function refreshUsage({
  registry,
  server,
  presentations,
  environmentIds,
  input,
}: {
  registry: AtomRegistry.AtomRegistry;
  server: Pick<
    ReturnType<typeof createServerEnvironmentAtoms>,
    "usageSummary" | "holdUsageSummary" | "refreshUsageRates" | "usageModelFilterAtom"
  >;
  presentations: {
    readonly presentationAtom: (
      environmentId: EnvironmentId,
    ) => Atom.Atom<Pick<EnvironmentPresentation, "connection"> | null>;
  };
  environmentIds: readonly EnvironmentId[];
  input: UsageSummaryInput;
}): Promise<void> {
  await Promise.all(
    environmentIds.map((environmentId) => {
      const target = {
        environmentId,
        input: usageSummaryInput(input, registry.get(server.usageModelFilterAtom(environmentId))),
      };
      return server.holdUsageSummary(registry, target, async (ready) => {
        const query = server.usageSummary(target);
        const presentation = presentations.presentationAtom(environmentId);
        const controller = new AbortController();
        const abortWhenDisconnected = () => {
          if (registry.get(presentation)?.connection.phase !== "connected") controller.abort();
        };
        const unsubscribe = registry.subscribe(presentation, abortWhenDisconnected);
        abortWhenDisconnected();
        try {
          const ratesResult = await runAtomCommand(
            registry,
            server.refreshUsageRates,
            { environmentId, input: {} },
            { reportFailure: false, signal: controller.signal },
          );
          const sessionUnavailable =
            ratesResult._tag === "Failure" &&
            isEnvironmentRpcUnavailable(squashAtomCommandFailure(ratesResult));
          const forced = !sessionUnavailable && !controller.signal.aborted;
          // Restart a read mounted meanwhile while it still waits, so it never asks the server.
          registry.refresh(query);
          ready(forced);
          if (!forced) return;
          await executeAtomQuery(registry, query, {
            reportFailure: false,
            signal: controller.signal,
          });
        } finally {
          unsubscribe();
        }
      });
    }),
  );
}

const REMINDER_LEAD_MS: Record<Exclude<ResetCreditReminder, "off">, number> = {
  "1h": 60 * 60_000,
  "6h": 6 * 60 * 60_000,
  "24h": 24 * 60 * 60_000,
};

export interface ResetCreditOwner {
  readonly providerName: string;
  readonly resetCredits: ServerProviderResetCredits | undefined;
}

/** The soonest banked credit that is inside the reminder lead and not yet expired, if any. */
export function expiringResetCredit(
  owners: ReadonlyArray<ResetCreditOwner>,
  reminder: ResetCreditReminder,
  nowMs: number,
): {
  readonly providerName: string;
  readonly availableCount: number;
  readonly expiresAt: number;
} | null {
  if (reminder === "off") return null;
  let soonest: ReturnType<typeof expiringResetCredit> = null;
  for (const { providerName, resetCredits: entry } of owners) {
    const expiresAt = entry?.nextExpiresAt ? Date.parse(entry.nextExpiresAt) : Number.NaN;
    if (!entry?.availableCount || !(expiresAt > nowMs)) continue;
    if (expiresAt - REMINDER_LEAD_MS[reminder] > nowMs) continue;
    if (soonest === null || expiresAt < soonest.expiresAt) {
      soonest = { providerName, availableCount: entry.availableCount, expiresAt };
    }
  }
  return soonest;
}

/** A limit account's name in reminder copy: a hub account is named by its provider. */
export function limitAccountProviderName(
  account: Pick<LimitAccount, "driver" | "displayName" | "environments">,
): string {
  return providerNames({
    driver: account.driver,
    displayName: (account.environments.length > 0 && account.displayName) || undefined,
  }).name;
}

/** The expiring credit, if any, of the accounts a thread's provider and model draw on. */
export function threadExpiringResetCredit(
  config: Pick<ServerConfig, "providers" | "usageLimitSources" | "settings"> | null,
  selection: { readonly instanceId: ProviderInstanceId; readonly model: string | null } | null,
  nowMs: number,
): ReturnType<typeof expiringResetCredit> {
  const provider = config?.providers.find((entry) => entry.instanceId === selection?.instanceId);
  if (!config || !selection || !provider) return null;
  const sources = config.usageLimitSources ?? [];
  const accounts =
    collectProviderUsageLimits(
      provider.instanceId,
      config.providers,
      sources,
      nowMs,
      selection.model,
    )?.accounts ?? [];
  // Without a hub a thread spends only its own login; a hub may route it to any account it reports.
  const owners =
    instanceHubs(provider, sources).length > 0
      ? accounts.map((account) => ({
          providerName: providerNames({
            driver: account.driver,
            displayName: (account.instanceId && account.displayName?.trim()) || undefined,
          }).name,
          resetCredits: account.limits.resetCredits,
        }))
      : [
          {
            providerName: providerNames(provider).name,
            resetCredits: (
              accounts.find((account) => account.instanceId === provider.instanceId)?.limits ??
              provider.usageLimits
            )?.resetCredits,
          },
        ];
  return expiringResetCredit(owners, config.settings.resetCreditReminder, nowMs);
}

export interface ResetCreditReminderDue {
  /** Stable per credit expiry and lead: dedupes a reminder across reloads and names its notification. */
  readonly key: string;
  /** The environments whose settings asked for it. */
  readonly environmentIds: ReadonlyArray<EnvironmentId>;
  readonly providerName: string;
  readonly availableCount: number;
  readonly expiresAt: number;
  readonly remindAt: number;
}

/**
 * Reminders the environments' settings ask for, one per account, soonest first; expired credits
 * are left out. An account seen on several environments takes the longest lead they ask for.
 */
export function resetCreditReminders(
  environments: ReadonlyMap<
    EnvironmentId,
    {
      readonly entry: { readonly target: { readonly label: string } };
      readonly serverConfig: Pick<
        ServerConfig,
        "providers" | "usageLimitSources" | "settings"
      > | null;
    }
  >,
  nowMs: number,
): ReadonlyArray<ResetCreditReminderDue> {
  // Limit accounts leave out a login whose windows are unreadable; its banked credit still expires.
  const unread = [...environments].flatMap(([environmentId, { entry, serverConfig }]) =>
    (serverConfig?.providers ?? []).flatMap((provider) =>
      provider.enabled && provider.usageLimits && limitsNotice(provider.usageLimits) !== null
        ? [
            {
              key: `${environmentId}:${provider.instanceId}`,
              driver: provider.driver,
              displayName: provider.displayName?.trim() || null,
              environments: [{ environmentId, label: entry.target.label }],
              redeem: null,
              limits: provider.usageLimits,
            },
          ]
        : [],
    ),
  );
  // A merged hub account keeps one redemption environment; every environment reporting its credit
  // asked for a lead too. A credit id names one credit, so it matches the reports across hubs.
  const creditEnvironments = new Map<string, Set<EnvironmentId>>();
  for (const [environmentId, { serverConfig }] of environments) {
    for (const source of serverConfig?.usageLimitSources ?? []) {
      for (const account of source.accounts) {
        const creditId = account.usageLimits.resetCredits?.nextCreditId;
        if (!creditId) continue;
        const seen = creditEnvironments.get(creditId) ?? new Set();
        creditEnvironments.set(creditId, seen.add(environmentId));
      }
    }
  }
  const reminders: ResetCreditReminderDue[] = [];
  const remindedCredits = new Set<string>();
  for (const account of [...collectLimitAccounts(environments), ...unread]) {
    const credits = account.limits.resetCredits;
    const expiresAt = credits?.nextExpiresAt ? Date.parse(credits.nextExpiresAt) : Number.NaN;
    if (!credits?.availableCount || !(expiresAt > nowMs)) continue;
    // A local hub reached from two environments stays two accounts, with one credit between them.
    if (credits.nextCreditId) {
      if (remindedCredits.has(credits.nextCreditId)) continue;
      remindedCredits.add(credits.nextCreditId);
    }
    const reporting = credits.nextCreditId
      ? creditEnvironments.get(credits.nextCreditId)
      : undefined;
    const environmentIds =
      account.environments.length > 0
        ? account.environments.map(({ environmentId }) => environmentId)
        : reporting
          ? [...reporting]
          : account.redeem
            ? [account.redeem.environmentId]
            : [];
    let lead: Exclude<ResetCreditReminder, "off"> | null = null;
    for (const environmentId of environmentIds) {
      const wanted = environments.get(environmentId)?.serverConfig?.settings.resetCreditReminder;
      if (wanted === undefined || wanted === "off") continue;
      if (lead === null || REMINDER_LEAD_MS[wanted] > REMINDER_LEAD_MS[lead]) lead = wanted;
    }
    if (lead === null) continue;
    reminders.push({
      key: `${account.key}:${credits.nextExpiresAt}:${lead}`,
      environmentIds,
      providerName: limitAccountProviderName(account),
      availableCount: credits.availableCount,
      expiresAt,
      remindAt: expiresAt - REMINDER_LEAD_MS[lead],
    });
  }
  return reminders.sort((a, b) => a.remindAt - b.remindAt);
}

export function resetCreditReminderText(
  reminder: Pick<ResetCreditReminderDue, "providerName" | "availableCount" | "expiresAt">,
  nowMs: number,
  resolve: M = mSource,
): { readonly title: string; readonly body: string } {
  const values = {
    name: reminder.providerName,
    count: reminder.availableCount,
    expires: formatDuration(reminder.expiresAt - nowMs, resolve),
  };
  return {
    title: resolve(msg("Reset credit expiring soon")),
    body: resolve(
      msg`${plural(
        { count: values.count },
        {
          one: part`Your ${{ name: values.name }} reset credit expires in ${{ expires: values.expires }}. Use it the next time you hit a limit.`,
          other: part`You have ${{ count: values.count }} ${{ name: values.name }} reset credits. The next one expires in ${{ expires: values.expires }}.`,
        },
      )}`,
    ),
  };
}

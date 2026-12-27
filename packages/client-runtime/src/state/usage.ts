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
import type { ServerProviderResetCredits } from "@t3tools/contracts/providerUsageLimits";
import type { ServerConfig } from "@t3tools/contracts/server";
import type { ResetCreditReminder } from "@t3tools/contracts/settings";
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

/** The soonest banked credit that is inside the reminder lead and not yet expired, if any. */
export function expiringResetCredit(
  credits: ReadonlyArray<ServerProviderResetCredits | undefined>,
  reminder: ResetCreditReminder,
  nowMs: number,
): { readonly availableCount: number; readonly expiresAt: number } | null {
  if (reminder === "off") return null;
  let soonest: { readonly availableCount: number; readonly expiresAt: number } | null = null;
  for (const entry of credits) {
    const expiresAt = entry?.nextExpiresAt ? Date.parse(entry.nextExpiresAt) : Number.NaN;
    if (!entry?.availableCount || !(expiresAt > nowMs)) continue;
    if (expiresAt - REMINDER_LEAD_MS[reminder] > nowMs) continue;
    if (soonest === null || expiresAt < soonest.expiresAt) {
      soonest = { availableCount: entry.availableCount, expiresAt };
    }
  }
  return soonest;
}

export interface ResetCreditReminderDue {
  /** Stable per credit expiry and lead: dedupes a reminder across reloads and names its notification. */
  readonly key: string;
  readonly environmentId: EnvironmentId;
  readonly providerName: string;
  readonly availableCount: number;
  readonly expiresAt: number;
  readonly remindAt: number;
}

/** Reminders each environment's settings ask for, soonest first; expired credits are left out. */
export function resetCreditReminders(
  environments: ReadonlyMap<
    EnvironmentId,
    { readonly serverConfig: Pick<ServerConfig, "providers" | "settings"> | null }
  >,
  nowMs: number,
): ReadonlyArray<ResetCreditReminderDue> {
  const reminders: ResetCreditReminderDue[] = [];
  for (const [environmentId, { serverConfig }] of environments) {
    const lead = serverConfig?.settings.resetCreditReminder;
    if (!serverConfig || lead === undefined || lead === "off") continue;
    for (const provider of serverConfig.providers) {
      const credits = provider.usageLimits?.resetCredits;
      const expiresAt = credits?.nextExpiresAt ? Date.parse(credits.nextExpiresAt) : Number.NaN;
      if (!provider.enabled || !credits?.availableCount || !(expiresAt > nowMs)) continue;
      reminders.push({
        key: `${environmentId}:${provider.instanceId}:${credits.nextExpiresAt}:${lead}`,
        environmentId,
        providerName: providerNames(provider).name,
        availableCount: credits.availableCount,
        expiresAt,
        remindAt: expiresAt - REMINDER_LEAD_MS[lead],
      });
    }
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

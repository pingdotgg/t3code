import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  ServerProviderResetCreditOption,
  ServerProviderResetCredits,
} from "@t3tools/contracts/providerUsageLimits";
import {
  UsageProviderKind,
  type UsageModelFilter,
  type UsageSummary,
  type UsageSummaryInput,
} from "@t3tools/contracts/usage";
import { claudeScopedWindowId, type LimitAccount } from "@t3tools/shared/usageLimits";
import * as Cause from "effect/Cause";
import * as Schema from "effect/Schema";
import type * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { mSource, msg } from "gt-i18n";
import type { M } from "gt-i18n";

import { errorDisplayMessage } from "../errors/translatable.ts";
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

// Older Claude servers sent only these fixed labels to distinguish reset kinds.
const legacyClaudeResetWindows = new Map([
  ["5-hour reset", "five_hour"],
  ["Weekly reset", "seven_day"],
  ["Fable reset", claudeScopedWindowId("Fable")],
]);

type ResetAccount = Pick<LimitAccount, "driver" | "limits">;

function creditsForUsageBars({ driver, limits }: ResetAccount) {
  const credits = limits.resetCredits;
  if (!credits?.availableCount || credits.options?.length === 0) return undefined;
  // A total from an older Claude server could be entirely Fable credits. Only the
  // account-level composer can offer it without implying that it resets a specific bar.
  if (driver === "claudeAgent" && !credits.options) return undefined;
  return credits;
}

function resetWindowId(account: ResetAccount, option: ServerProviderResetCreditOption) {
  return (
    option.displayWindowId ??
    (account.driver === "claudeAgent" ? legacyClaudeResetWindows.get(option.label) : undefined)
  );
}

/** A single account can show one total in its heading unless the choices differ by bar. */
export function resetCountInHeading(account: ResetAccount): number {
  const credits = creditsForUsageBars(account);
  return credits?.options?.some((option) => resetWindowId(account, option) !== undefined)
    ? 0
    : (credits?.availableCount ?? 0);
}

export function resetCreditsForWindow(
  account: ResetAccount,
  windowId: string,
): ServerProviderResetCredits | undefined {
  const credits = creditsForUsageBars(account);
  if (!credits?.options) return credits;
  const options = credits.options.filter((option) => {
    const target = resetWindowId(account, option);
    return target === undefined || target === windowId;
  });
  if (options.length === 0) return undefined;
  if (options.length === credits.options.length) return credits;
  return {
    options,
    availableCount: options.reduce((total, option) => total + option.availableCount, 0),
  };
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

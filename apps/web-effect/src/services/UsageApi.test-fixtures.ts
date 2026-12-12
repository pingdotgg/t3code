import {
  ProviderDriverKind,
  ProviderInstanceId,
  ServerProvider,
  UsageSummary,
  type ProviderUsageAccess,
  type UsageLimitSourceSnapshots,
  type ProviderConsumeResetCreditResult,
  type UsageModelPriceOverride,
  type UsageSummaryInput,
} from "@t3tools/contracts";
import { memoryEnvironmentId } from "./T3Server.test-fixtures.ts";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import { type UsageAccessContext } from "../domain/usage/usageModel.ts";
import { type UsageApi } from "./UsageApi.ts";

const memorySummary = Schema.decodeSync(UsageSummary)({
  contractVersion: 6,
  readAt: "2026-11-26T12:00:00.000Z",
  timeZone: "UTC",
  sinceDay: "2026-10-28",
  untilDay: "2026-11-26",
  buckets: [
    {
      day: "2026-11-25",
      provider: "claude",
      model: "claude-opus-4-5",
      totals: {
        uncachedInputTokens: 280_000,
        cachedInputTokens: 640_000,
        cacheCreationTokens: 0,
        outputTokens: 82_000,
        reasoningTokens: 0,
      },
      costUsd: 3.12,
      cacheSavingsUsd: 1.3,
      costSource: "modelPriced",
      records: 40,
      unpricedRecords: 0,
      sessions: 9,
    },
    {
      day: "2026-11-26",
      provider: "codex",
      model: "gpt-5.5",
      totals: {
        uncachedInputTokens: 140_000,
        cachedInputTokens: 320_000,
        cacheCreationTokens: 0,
        outputTokens: 36_000,
        reasoningTokens: 0,
      },
      costUsd: 1.7,
      cacheSavingsUsd: 0.64,
      costSource: "modelPriced",
      records: 22,
      unpricedRecords: 0,
      sessions: 5,
    },
  ],
  // Muse stands in for a slow source the server never finishes, as real data has one.
  sources: (["claude", "codex", "muse"] as const).map((provider) => ({
    fingerprint: {
      hostId: "memory-host",
      provider,
      resolvedHomePath: `/home/memory/.${provider}`,
      volumeId: "1:1",
    },
    status: "ok" as const,
    scannedFiles: provider === "muse" ? 0 : 3,
    skippedFiles: 0,
    malformedRecords: 0,
    distinctSessions: { claude: 9, codex: 5, muse: 0 }[provider],
    message: null,
    ...(provider === "muse" ? { refreshing: true as const } : {}),
  })),
  pricing: { status: "fresh", source: "memory", fetchedAt: null, knownModels: 2 },
  scanDurationMs: 12,
});

const decodeServerProvider = Schema.decodeSync(ServerProvider);

const memoryLimitProvider = (credits: number) =>
  decodeServerProvider({
    instanceId: "claudeAgent",
    driver: "claudeAgent",
    enabled: true,
    installed: true,
    version: "2.0.0",
    status: "ready",
    auth: { status: "authenticated", label: "Max" },
    checkedAt: "2026-11-26T12:00:00.000Z",
    models: [],
    usageLimits: {
      checkedAt: "2026-11-26T12:00:00.000Z",
      windows: [
        {
          id: "five_hour",
          kind: "session",
          label: "Session",
          usedPercent: 38,
          resetsAt: "2026-11-26T15:00:00.000Z",
          windowDurationMins: 300,
        },
        {
          id: "seven_day",
          kind: "weekly",
          label: "Weekly",
          usedPercent: 65,
          resetsAt: "2026-11-29T00:00:00.000Z",
          windowDurationMins: 10080,
        },
      ],
      resetCredits: { availableCount: credits },
    },
  });

export interface UsageMemoryOptions {
  /** Saved usage access answers; when given, the summary asks about Claude Code and Codex. */
  readonly access?: SubscriptionRef.SubscriptionRef<
    Readonly<Record<ProviderInstanceId, ProviderUsageAccess>>
  >;
  /** Hub and HTTP quota sources the environment's config reports. */
  readonly usageLimitSources?: UsageLimitSourceSnapshots;
}

const MEMORY_ACCESS_AGENTS = [
  { driver: "claudeAgent", provider: "claude" },
  { driver: "codex", provider: "codex" },
] as const;

export const makeMemory = Effect.fn("UsageApi.makeMemory")(function* (
  options: UsageMemoryOptions = {},
) {
  const access =
    options.access ??
    (yield* SubscriptionRef.make<Readonly<Record<ProviderInstanceId, ProviderUsageAccess>>>({}));
  const accessRequests =
    options.access === undefined
      ? []
      : MEMORY_ACCESS_AGENTS.map(({ driver, provider }) => ({
          instanceId: ProviderInstanceId.make(driver),
          driver: ProviderDriverKind.make(driver),
          provider,
          paths: [],
        }));
  const prices = yield* Ref.make<Readonly<Record<string, UsageModelPriceOverride>>>({});
  const credits = yield* Ref.make(1);
  const environment = Effect.map(Ref.get(prices), (current) => ({
    environmentId: memoryEnvironmentId,
    label: "This computer",
    chatGptSharing: true,
    keybindings: DEFAULT_RESOLVED_KEYBINDINGS,
    prices: current,
    aliases: {},
  }));
  return {
    environment,
    summary: (input: UsageSummaryInput) =>
      Stream.make({
        ...memorySummary,
        sinceDay: input.sinceDay,
        untilDay: input.untilDay,
        accessRequests,
      }),
    allowLimitsRefresh: Effect.void,
    limitSource: () =>
      Stream.fromEffect(
        Effect.map(Ref.get(credits), (left) => ({
          environmentId: memoryEnvironmentId,
          label: "This computer",
          providers: [memoryLimitProvider(left)],
          ...(options.usageLimitSources === undefined
            ? {}
            : { usageLimitSources: options.usageLimitSources }),
        })),
      ),
    consumeResetCredit: () =>
      Ref.modify(credits, (left): readonly [ProviderConsumeResetCreditResult, number] =>
        left === 0
          ? [{ outcome: "noCredit" as const }, 0]
          : [{ outcome: "reset" as const }, left - 1],
      ),
    savePrices: (patch) =>
      Ref.update(prices, (current) => {
        const next: Record<string, UsageModelPriceOverride> = { ...current };
        for (const [model, price] of Object.entries(patch.usagePriceOverrides ?? {})) {
          if (price === null) delete next[model];
          else next[model] = price;
        }
        return next;
      }),
    priceAccess: Effect.succeed("granted" as const),
    accessContext: SubscriptionRef.changes(access).pipe(
      Stream.map((answers): UsageAccessContext => ({
        canAnswer: true,
        settings: {
          providerInstances: Object.fromEntries(
            Object.entries(answers).map(([id, usageAccess]) => [id, { usageAccess }]),
          ),
        },
        providers: MEMORY_ACCESS_AGENTS.map(({ driver }) => ({
          instanceId: ProviderInstanceId.make(driver),
          driver: ProviderDriverKind.make(driver),
          enabled: true,
        })),
      })),
    ),
    saveAccess: (instanceId, _driver, answer) =>
      SubscriptionRef.update(access, (answers) => ({ ...answers, [instanceId]: answer })),
  } satisfies UsageApi;
});

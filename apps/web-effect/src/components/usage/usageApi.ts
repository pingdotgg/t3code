import {
  AuthProvidersManageScope,
  AuthSettingsWriteScope,
  ProviderDriverKind,
  ProviderInstanceId,
  ServerProvider,
  UsageSummary,
  WS_METHODS,
  withProviderUsageAccess,
  type ProviderConsumeResetCreditInput,
  type ProviderUsageAccess,
  type ProviderConsumeResetCreditResult,
  type ServerConfig as ServerConfigValue,
  type UsageModelPriceOverride,
  type UsageSummaryInput,
} from "@t3tools/contracts";
import { memoryEnvironmentId } from "../../services/T3Server.test-fixtures.ts";
import { DEFAULT_RESOLVED_KEYBINDINGS } from "@t3tools/shared/keybindings";
import { usesChatGptSharing } from "@t3tools/shared/usageLimits";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as Environments from "../../services/Environments.ts";
import * as ServerConfig from "../../services/ServerConfig.ts";
import * as T3Rpc from "../../services/T3Rpc.ts";
import { type LimitSource, type UsageAccessContext, UsageEnvironment } from "./usageModel.ts";

class UsageConfigMissingError extends Schema.TaggedError<UsageConfigMissingError>()(
  "UsageConfigMissingError",
  {},
) {
  override get message(): string {
    return "The server sent no config.";
  }
}

class UsageRequestError extends Schema.TaggedError<UsageRequestError>()("UsageRequestError", {
  operation: Schema.Literals([
    "readConfig",
    "summary",
    "refreshProviders",
    "consumeResetCredit",
    "savePrices",
    "saveAccess",
  ]),
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return `Usage request '${this.operation}' failed.`;
  }
}

type UsageError = UsageConfigMissingError | UsageRequestError;

/** What the Usage page shows for a failure: the server's own reason, as apps/web shows it. */
export const usageErrorText = (error: UsageError): string => {
  if (error._tag === "UsageConfigMissingError") return error.message;
  const cause = error.cause;
  return typeof cause === "object" && cause !== null && "message" in cause
    ? String(cause.message)
    : String(cause);
};

export interface UsageApi {
  readonly environment: Effect.Effect<UsageEnvironment, UsageError>;
  /**
   * A window's summary: the server's saved scan first, then a fresh read, then one that waits for
   * slow sources. Answers are kept for a minute, so reopening Usage or switching windows is instant.
   * `fresh` skips the kept answer and refreshes model rates first, as the Refresh button does.
   */
  readonly summary: (
    input: UsageSummaryInput,
    fresh: boolean,
  ) => Stream.Stream<UsageSummary, UsageError>;
  /**
   * The providers and quota sources that report rate limits, live from the config stream;
   * `refresh` asks each provider to read them again first.
   */
  readonly limitSource: (refresh: boolean) => Stream.Stream<LimitSource, UsageRequestError>;
  readonly consumeResetCredit: (
    input: ProviderConsumeResetCreditInput,
  ) => Effect.Effect<ProviderConsumeResetCreditResult, UsageRequestError>;
  /** Writes custom model prices and mappings; `null` removes one. */
  readonly savePrices: (patch: {
    readonly usagePriceOverrides?: Readonly<Record<string, UsageModelPriceOverride | null>>;
    readonly usageModelAliases?: Readonly<Record<string, string | null>>;
  }) => Effect.Effect<void, UsageRequestError>;
  /**
   * apps/web's price dialog status: whether the environment is offline, or this session may
   * write its settings.
   */
  readonly priceAccess: Effect.Effect<"offline" | "denied" | "granted">;
  /** Whether this session may answer usage access, and which agents are answered, live. */
  readonly accessContext: Stream.Stream<UsageAccessContext>;
  /** Records the user's usage access answer on the agent's provider instance. */
  readonly saveAccess: (
    instanceId: ProviderInstanceId,
    driver: ProviderDriverKind,
    access: ProviderUsageAccess,
  ) => Effect.Effect<void, UsageError>;
}

const SUMMARY_KEEP_MS = 60_000;

/** What a kept answer is filed under: the whole request, the model filter included. */
function summaryKey(request: UsageSummaryInput): string {
  return JSON.stringify(request);
}

const settled = (summary: UsageSummary) =>
  !summary.sources.some((source) => source.refreshing === true);

/** The providers the Limits tab reads, without the model and command lists it never shows. */
export const limitSourceOf = (config: ServerConfigValue): LimitSource => ({
  environmentId: config.environment.environmentId,
  label: config.environment.label,
  providers: config.providers
    .filter((provider) => provider.usageLimits !== undefined)
    .map((provider) => ({ ...provider, models: [], slashCommands: [], skills: [] })),
  ...(config.usageLimitSources === undefined
    ? {}
    : { usageLimitSources: config.usageLimitSources }),
});

const accessContextOf = (config: ServerConfigValue, canAnswer: boolean): UsageAccessContext => ({
  canAnswer,
  settings: {
    providerInstances: Object.fromEntries(
      Object.entries(config.settings.providerInstances).map(([id, instance]) => [
        id,
        instance.usageAccess === undefined ? {} : { usageAccess: instance.usageAccess },
      ]),
    ),
  },
  providers: config.providers.map((provider) => ({
    instanceId: provider.instanceId,
    driver: provider.driver,
    enabled: provider.enabled,
    displayName: provider.displayName,
    accentColor: provider.accentColor,
  })),
});

const environmentOf = (config: ServerConfigValue): UsageEnvironment => ({
  environmentId: config.environment.environmentId,
  label: config.environment.label,
  chatGptSharing: config.providers.some(usesChatGptSharing),
  keybindings: config.keybindings,
  prices: { ...config.settings.usagePriceOverrides },
  aliases: { ...config.settings.usageModelAliases },
});

export const make = Effect.fn("UsageApi.make")(function* () {
  const rpc = yield* T3Rpc.T3Rpc;
  const client = rpc.client;
  const environments = yield* Environments.Environments;
  const liveConfig = (yield* ServerConfig.ServerConfig).config;
  const kept = yield* Ref.make(
    new Map<string, { readonly at: number; readonly summary: UsageSummary }>(),
  );

  // The session's config subscription already holds it, as apps/web reads it: no request.
  const readConfig = Stream.runHead(liveConfig).pipe(
    Effect.mapError((cause) => new UsageRequestError({ operation: "readConfig", cause })),
    Effect.flatMap(
      Option.match({
        onNone: () => Effect.fail(new UsageConfigMissingError()),
        onSome: Effect.succeed,
      }),
    ),
  );

  const summary = (
    input: UsageSummaryInput,
    fresh: boolean,
  ): Stream.Stream<UsageSummary, UsageError> =>
    Stream.unwrap(
      Effect.gen(function* () {
        const c = yield* client.pipe(
          Effect.mapError((cause) => new UsageRequestError({ operation: "summary", cause })),
        );
        const config = yield* readConfig;
        const modelFilter = config.settings.usageModelFilter;
        const request = modelFilter === undefined ? input : { ...input, modelFilter };
        const key = summaryKey(request);
        const now = yield* Clock.currentTimeMillis;
        const held = (yield* Ref.get(kept)).get(key);
        const keep = (answer: UsageSummary) =>
          Effect.flatMap(Clock.currentTimeMillis, (at) =>
            Ref.update(kept, (map) => new Map(map).set(key, { at, summary: answer })),
          ).pipe(Effect.as(answer));
        const get = (extra: Partial<UsageSummaryInput>) =>
          c[WS_METHODS.serverGetUsageSummary]({ ...request, ...extra }).pipe(
            Effect.mapError((cause) => new UsageRequestError({ operation: "summary", cause })),
            Effect.flatMap(keep),
          );
        // A plain read, then one that waits for sources still scanning.
        const read: Stream.Stream<UsageSummary, UsageRequestError> = Stream.unwrap(
          Effect.map(get({}), (answer) =>
            settled(answer)
              ? Stream.make(answer)
              : Stream.concat(
                  Stream.make(answer),
                  Stream.fromEffect(get({ awaitRefresh: true })).pipe(
                    Stream.catch(() => Stream.empty),
                  ),
                ),
          ),
        );
        if (fresh) {
          yield* c[WS_METHODS.serverRefreshUsageRates]({}).pipe(Effect.ignore);
          return read;
        }
        if (held !== undefined && now - held.at < SUMMARY_KEEP_MS) return Stream.make(held.summary);
        if (held !== undefined) return Stream.concat(Stream.make(held.summary), read);
        // The saved answer only speeds things up; without it the plain read still answers.
        return Stream.unwrap(
          get({ provisional: true }).pipe(
            Effect.match({
              onFailure: () => read,
              onSuccess: (saved) =>
                settled(saved) ? Stream.make(saved) : Stream.concat(Stream.make(saved), read),
            }),
          ),
        );
      }),
    );

  return {
    environment: Effect.map(readConfig, environmentOf),
    summary,
    limitSource: (refresh: boolean) => {
      const live = liveConfig.pipe(
        Stream.map(limitSourceOf),
        Stream.mapError((cause) => new UsageRequestError({ operation: "readConfig", cause })),
      );
      return refresh
        ? Stream.unwrap(
            client.pipe(
              Effect.flatMap((c) => c[WS_METHODS.serverRefreshProviders]({})),
              Effect.mapError(
                (cause) => new UsageRequestError({ operation: "refreshProviders", cause }),
              ),
              Effect.as(live),
            ),
          )
        : live;
    },
    consumeResetCredit: Effect.fn("UsageApi.consumeResetCredit")(function* (
      input: ProviderConsumeResetCreditInput,
    ) {
      return yield* client.pipe(
        Effect.flatMap((c) => c[WS_METHODS.providerConsumeResetCredit](input)),
        Effect.mapError(
          (cause) => new UsageRequestError({ operation: "consumeResetCredit", cause }),
        ),
      );
    }),
    savePrices: Effect.fn("UsageApi.savePrices")(function* (patch: {
      readonly usagePriceOverrides?: Readonly<Record<string, UsageModelPriceOverride | null>>;
      readonly usageModelAliases?: Readonly<Record<string, string | null>>;
    }) {
      yield* client.pipe(
        Effect.flatMap((c) => c[WS_METHODS.serverUpdateSettings]({ patch })),
        Effect.mapError((cause) => new UsageRequestError({ operation: "savePrices", cause })),
      );
      yield* Ref.set(kept, new Map());
    }),
    priceAccess: Effect.gen(function* () {
      const environmentId = yield* rpc.environmentId;
      const state = yield* Stream.runHead(environments.connectionState(environmentId));
      if (Option.isSome(state) && state.value.phase !== "connected") return "offline" as const;
      return yield* environments.sessionGrants(environmentId).pipe(
        Effect.map((grants) =>
          grants.scopes.includes(AuthSettingsWriteScope)
            ? ("granted" as const)
            : ("denied" as const),
        ),
        Effect.orElseSucceed(() => "denied" as const),
      );
    }),
    accessContext: Stream.unwrap(
      Effect.gen(function* () {
        const canAnswer = yield* rpc.environmentId.pipe(
          Effect.flatMap(environments.sessionGrants),
          Effect.map((grants) => grants.scopes.includes(AuthProvidersManageScope)),
          Effect.orElseSucceed(() => false),
        );
        return liveConfig.pipe(
          ServerConfig.selectConfig(["settings", "providers"], (config) =>
            accessContextOf(config, canAnswer),
          ),
        );
      }),
    ),
    saveAccess: Effect.fn("UsageApi.saveAccess")(function* (
      instanceId: ProviderInstanceId,
      driver: ProviderDriverKind,
      access: ProviderUsageAccess,
    ) {
      // The save rewrites the instance, so it starts from the live settings.
      const config = yield* readConfig;
      yield* client.pipe(
        Effect.flatMap((c) =>
          c[WS_METHODS.serverUpdateSettings]({
            patch: {},
            providerInstanceMutation: {
              operation: "upsert",
              instanceId,
              instance: withProviderUsageAccess(
                config.settings.providerInstances[instanceId],
                driver,
                access,
              ),
            },
          }),
        ),
        Effect.mapError((cause) => new UsageRequestError({ operation: "saveAccess", cause })),
      );
      yield* Ref.set(kept, new Map());
    }),
  } satisfies UsageApi;
});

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
    // oxlint-disable-next-line t3code/no-untranslated-copy -- fixture: the provider names the plan
    auth: { status: "authenticated", label: "Max" },
    checkedAt: "2026-11-26T12:00:00.000Z",
    models: [],
    usageLimits: {
      checkedAt: "2026-11-26T12:00:00.000Z",
      windows: [
        {
          id: "five_hour",
          kind: "session",
          // oxlint-disable-next-line t3code/no-untranslated-copy -- fixture: the provider labels its windows
          label: "Session",
          usedPercent: 38,
          resetsAt: "2026-11-26T15:00:00.000Z",
          windowDurationMins: 300,
        },
        {
          id: "seven_day",
          kind: "weekly",
          // oxlint-disable-next-line t3code/no-untranslated-copy -- fixture: the provider labels its windows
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
    // oxlint-disable-next-line t3code/no-untranslated-copy -- fixture: the server names its environment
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
    limitSource: () =>
      Stream.fromEffect(
        Effect.map(Ref.get(credits), (left) => ({
          environmentId: memoryEnvironmentId,
          // oxlint-disable-next-line t3code/no-untranslated-copy -- fixture: the server names its environment
          label: "This computer",
          providers: [memoryLimitProvider(left)],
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

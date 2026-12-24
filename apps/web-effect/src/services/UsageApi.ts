import { AuthProvidersManageScope, AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import {
  ProviderDriverKind,
  ProviderInstanceId,
  withProviderUsageAccess,
  type ProviderUsageAccess,
} from "@t3tools/contracts/providerInstance";
import { UsageSummary, type UsageSummaryInput } from "@t3tools/contracts/usage";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import {
  type ProviderConsumeResetCreditInput,
  type ProviderConsumeResetCreditResult,
} from "@t3tools/contracts/providerUsageLimits";
import { type ServerConfig as ServerConfigValue } from "@t3tools/contracts/server";
import { type UsageModelPriceOverride } from "@t3tools/contracts/settings";
import { usesChatGptSharing } from "@t3tools/shared/usageLimits";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as Environments from "./Environments.ts";
import * as ServerConfig from "./ServerConfig.ts";
import * as T3Rpc from "./T3Rpc.ts";
import {
  type LimitSource,
  type UsageAccessContext,
  UsageEnvironment,
} from "../domain/usage/usageModel.ts";

export class UsageConfigMissingError extends Schema.TaggedError<UsageConfigMissingError>()(
  "UsageConfigMissingError",
  {},
) {
  override get message(): string {
    return "The server sent no config.";
  }
}

export class UsageRequestError extends Schema.TaggedError<UsageRequestError>()(
  "UsageRequestError",
  {
    operation: Schema.Literals([
      "readConfig",
      "summary",
      "refreshProviders",
      "consumeResetCredit",
      "savePrices",
      "saveAccess",
    ]),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Usage request '${this.operation}' failed.`;
  }
}

export const UsageError = Schema.Union([UsageConfigMissingError, UsageRequestError]);
export type UsageError = typeof UsageError.Type;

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
   * slow sources. Answers are kept for two minutes, so reopening Usage or switching windows is
   * instant, and automatic reads let the server reuse a scan from the last minute. `fresh` skips
   * both and refreshes model rates first, as the Refresh button does.
   */
  readonly summary: (
    input: UsageSummaryInput,
    fresh: boolean,
  ) => Stream.Stream<UsageSummary, UsageError>;
  /**
   * The providers and quota sources that report rate limits, live from the config stream;
   * `refresh` asks each provider to read them again first, at most once per 5 minutes unless
   * `allowLimitsRefresh` ran since.
   */
  readonly limitSource: (refresh: boolean) => Stream.Stream<LimitSource, UsageRequestError>;
  /** Lets the next `limitSource(true)` refresh at once, as apps/web's Refresh does. */
  readonly allowLimitsRefresh: Effect.Effect<void>;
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

const SUMMARY_KEEP_MS = 2 * 60_000;
const SUMMARY_MAX_STALE_MS = 60_000;
// apps/web's refreshUsageLimits: an automatic refresh waits this long after the last one.
const LIMITS_REFRESH_MS = 5 * 60_000;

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
  // Infinity while a refresh is in flight, so a second one waits for the next window.
  const limitsRefreshAfter = yield* Ref.make(0);
  // Refresh was pressed since the last read: providers that read at most once per interval, such
  // as Antigravity, read again. It runs after an automatic refresh in flight, not with it.
  const freshRequested = yield* Ref.make(false);
  const limitsInFlight = yield* Ref.make<
    Option.Option<{ readonly done: Deferred.Deferred<void>; readonly fresh: boolean }>
  >(Option.none());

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
        const reuse = fresh ? {} : { maxStaleMs: SUMMARY_MAX_STALE_MS };
        // A plain read, then one that waits for sources still scanning.
        const read: Stream.Stream<UsageSummary, UsageRequestError> = Stream.unwrap(
          Effect.map(get(reuse), (answer) =>
            settled(answer)
              ? Stream.make(answer)
              : Stream.concat(
                  Stream.make(answer),
                  Stream.fromEffect(get({ ...reuse, awaitRefresh: true })).pipe(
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
      if (!refresh) return live;
      const refreshNow = Effect.gen(function* () {
        const done = yield* Deferred.make<void>();
        const fresh = yield* Ref.getAndSet(freshRequested, false);
        yield* Ref.set(limitsInFlight, Option.some({ done, fresh }));
        yield* Ref.set(limitsRefreshAfter, Number.POSITIVE_INFINITY);
        yield* client.pipe(
          // apps/web asks for limits only; a full provider refresh re-probes every agent.
          Effect.flatMap((c) =>
            c[WS_METHODS.serverRefreshProviders]({
              limitsOnly: true,
              omitProviders: true,
              fresh,
            }),
          ),
          Effect.mapError(
            (cause) => new UsageRequestError({ operation: "refreshProviders", cause }),
          ),
          Effect.ensuring(
            Effect.gen(function* () {
              const now = yield* Clock.currentTimeMillis;
              yield* Ref.set(limitsRefreshAfter, now + LIMITS_REFRESH_MS);
              yield* Ref.set(limitsInFlight, Option.none());
              yield* Deferred.succeed(done, undefined);
            }),
          ),
        );
      });
      return Stream.unwrap(
        Effect.gen(function* () {
          const pending = yield* Ref.get(limitsInFlight);
          if (Option.isSome(pending) && (yield* Ref.get(freshRequested))) {
            yield* Deferred.await(pending.value.done);
            // A Refresh joins one already reading fresh; after an automatic one, it reads again.
            if (pending.value.fresh) yield* Ref.set(freshRequested, false);
            else yield* refreshNow;
            return live;
          }
          const now = yield* Clock.currentTimeMillis;
          if (now >= (yield* Ref.get(limitsRefreshAfter))) yield* refreshNow;
          return live;
        }),
      );
    },
    allowLimitsRefresh: Effect.andThen(
      Ref.set(freshRequested, true),
      Ref.update(limitsRefreshAfter, (after) => (after === Number.POSITIVE_INFINITY ? after : 0)),
    ),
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
      const state = yield* Stream.runHead(environments.connectionState(environmentId)).pipe(
        Effect.catchTags({ EnvironmentNotRegisteredError: () => Effect.succeedNone }),
      );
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

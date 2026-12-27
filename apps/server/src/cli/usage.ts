import * as NodeWS from "@effect/platform-node/NodeWS";
import { AuthOrchestrationReadScope, AuthDiagnosticsReadScope } from "@t3tools/contracts/auth";
import {
  CLIENT_CAPABILITIES_QUERY_PARAM,
  HTTP_USAGE_LIMIT_SOURCES_CAPABILITY,
  ORCHESTRATION_PROTOCOL_QUERY_PARAM,
  ORCHESTRATION_PROTOCOL_VERSION,
} from "@t3tools/contracts/environment";
import type { ServerProviderUsageWindow } from "@t3tools/contracts/providerUsageLimits";
import { WS_METHODS, WsRpcGroup } from "@t3tools/contracts/rpc";
import type { ServerConfig as ServerConfigSnapshot } from "@t3tools/contracts/server";
import { UsageDay, type UsageSummary } from "@t3tools/contracts/usage";
import {
  collectHttpQuotaSources,
  collectLimitAccounts,
  collectLimitNotices,
  remainingPercent,
} from "@t3tools/shared/usageLimits";
import { CacheSavings } from "@t3tools/shared/usageMerge";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";
import * as Socket from "effect/socket/Socket";
import * as Stream from "effect/Stream";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as GlobalFlag from "effect/cli/GlobalFlag";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as RpcClient from "effect/rpc/RpcClient";
import * as RpcSerialization from "effect/rpc/RpcSerialization";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerConfig from "../config.ts";
import { readLiveServerRuntimeState } from "../serverRuntimeState.ts";
import { baseDirFlag, resolveCliAuthConfig, type CliAuthLocationFlags } from "./config.ts";

class UsageCommandError extends Schema.TaggedError<UsageCommandError>()("UsageCommandError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {
  override readonly [Runtime.errorReported] = false;
}

const encodeReport = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const isUsageCommandError = Schema.is(UsageCommandError);
const CalendarDay = UsageDay.check(
  Schema.makeFilter(
    (day) => {
      const date = DateTime.make(`${day}T00:00:00Z`);
      return Option.isSome(date) && DateTime.formatIsoDate(date.value) === day;
    },
    { message: "Expected a valid calendar date (YYYY-MM-DD)." },
  ),
);

const reportWindow = (window: ServerProviderUsageWindow) => ({
  ...window,
  remainingPercent: remainingPercent(window),
});

function limitsReport(snapshot: ServerConfigSnapshot, readAt: string) {
  const presentations = new Map([
    [
      snapshot.environment.environmentId,
      {
        entry: { target: { label: snapshot.environment.label } },
        serverConfig: snapshot,
      },
    ],
  ]);
  return {
    readAt,
    cached: true,
    accounts: collectLimitAccounts(presentations).map((account) => ({
      id: account.key,
      driver: account.driver,
      displayName: account.displayName,
      email: account.email,
      plan: account.plan,
      sourceLabel: account.sourceLabel,
      limits: {
        checkedAt: account.limits.checkedAt,
        windows: account.limits.windows.map(reportWindow),
        ...(account.limits.resetCredits
          ? {
              resetCredits: {
                availableCount: account.limits.resetCredits.availableCount,
                nextExpiresAt: account.limits.resetCredits.nextExpiresAt,
              },
            }
          : {}),
      },
    })),
    quotaSources: collectHttpQuotaSources(presentations).map((source) => ({
      id: source.id,
      label: source.label,
      checkedAt: source.checkedAt,
      accounts: source.quotaAccounts?.map((account) => ({
        ...account,
        windows: account.windows.map(reportWindow),
      })),
    })),
    notices: collectLimitNotices(presentations),
  };
}

function usageReport(name: "tokens" | "cost", summary: UsageSummary) {
  if (name === "cost") {
    const savings = new CacheSavings();
    for (const bucket of summary.buckets) savings.add(bucket);
    return {
      ...summary,
      costKind: "api-equivalent",
      costUsd: summary.buckets.reduce((sum, bucket) => sum + bucket.costUsd, 0),
      cacheSavingsUsd: savings.amount,
      cacheSavingsStatus: savings.status,
      unpricedRecords: summary.buckets.reduce((sum, bucket) => sum + bucket.unpricedRecords, 0),
    };
  }
  const totals = {
    uncachedInputTokens: 0,
    cachedInputTokens: 0,
    cacheCreationTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
  };
  for (const bucket of summary.buckets) {
    totals.uncachedInputTokens += bucket.totals.uncachedInputTokens;
    totals.cachedInputTokens += bucket.totals.cachedInputTokens;
    totals.cacheCreationTokens += bucket.totals.cacheCreationTokens;
    totals.outputTokens += bucket.totals.outputTokens;
    totals.reasoningTokens += bucket.totals.reasoningTokens;
  }
  return {
    ...summary,
    totals,
    totalTokens:
      totals.uncachedInputTokens +
      totals.cachedInputTokens +
      totals.cacheCreationTokens +
      totals.outputTokens,
  };
}

// Limit the CLI output to routing and quota fields. Never serialize the whole config,
// authentication object, account identifiers, reset credits or credential fingerprints.
function providerReport(snapshot: ServerConfigSnapshot) {
  return {
    providers: snapshot.providers.map((provider) => {
      const limits = provider.usageLimits;
      const endpoint = provider.auth.endpoint ? URL.parse(provider.auth.endpoint) : null;
      return {
        instanceId: provider.instanceId,
        driver: provider.driver,
        enabled: provider.enabled,
        installed: provider.installed,
        status: provider.status,
        auth: provider.auth.status,
        endpoint: provider.auth.endpointUnknown
          ? "unknown"
          : provider.auth.endpoint
            ? endpoint?.protocol === "https:" || endpoint?.protocol === "http:"
              ? endpoint.origin
              : "unknown"
            : undefined,
        checkedAt: provider.checkedAt,
        available: provider.availability !== "unavailable",
        supervised: provider.supportedRuntimeModes?.includes("approval-required") ?? true,
        incomplete: provider.modelsIncomplete || provider.modelsRetained || false,
        models: provider.models.map(({ slug, name, subProvider }) => ({
          slug,
          name,
          blocked:
            provider.subProviders?.some(
              (sub) => sub.name === subProvider && sub.unavailableReason !== undefined,
            ) ?? false,
        })),
        limits: limits && {
          checkedAt: limits.checkedAt,
          unavailable: limits.unavailable?.reason,
          needsUsageAccess: limits.needsUsageAccess,
          zeroSpendCap: limits.zeroSpendCap,
          windows: limits.windows.map(
            ({ kind, label, modelIds, providerIds, usedPercent, resetsAt, overageAllowed }) => ({
              kind,
              label,
              modelIds,
              providerIds,
              usedPercent,
              resetsAt,
              overageAllowed,
            }),
          ),
        },
      };
    }),
  };
}

const runUsage = Effect.fn("cli.usage")(
  function* (
    name: "providers" | "limits" | "tokens" | "cost",
    flags: CliAuthLocationFlags & {
      readonly since?: Option.Option<UsageDay>;
      readonly until?: Option.Option<UsageDay>;
    },
  ) {
    const today = UsageDay.make(DateTime.formatIsoDate(yield* DateTime.now));
    const sinceDay = flags.since ? Option.getOrElse(flags.since, () => today) : today;
    const untilDay = flags.until ? Option.getOrElse(flags.until, () => today) : today;
    if (name !== "limits" && sinceDay > untilDay) {
      return yield* new UsageCommandError({ message: "--since must not be after --until." });
    }
    const config = yield* resolveCliAuthConfig(flags, yield* GlobalFlag.LogLevel, {
      quietLogs: true,
      prepareDirectories: false,
    });
    const state = yield* readLiveServerRuntimeState(config.serverRuntimeStatePath);
    if (Option.isNone(state)) {
      return yield* new UsageCommandError({
        message: "Usage requires a running T3 Code server. Start t3 or select its --base-dir.",
      });
    }
    const url = new URL("/ws", state.value.origin);
    url.searchParams.set(
      ORCHESTRATION_PROTOCOL_QUERY_PARAM,
      String(ORCHESTRATION_PROTOCOL_VERSION),
    );
    url.searchParams.set(CLIENT_CAPABILITIES_QUERY_PARAM, HTTP_USAGE_LIMIT_SOURCES_CAPABILITY);
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";

    const report = yield* Effect.gen(function* () {
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      return yield* Effect.acquireUseRelease(
        auth.issueSession({
          scopes: [
            name === "limits" || name === "providers"
              ? AuthOrchestrationReadScope
              : AuthDiagnosticsReadScope,
          ],
          subject: "cli",
          label: "t3 usage cli",
          ttl: Duration.minutes(1),
        }),
        (session) =>
          Effect.gen(function* () {
            const protocolLayer = RpcClient.layerProtocolSocket().pipe(
              Layer.provide(
                Socket.layerWebSocket(url.toString(), {
                  headers: { authorization: `Bearer ${session.token}` },
                }).pipe(Layer.provide(NodeWS.layerWebSocketConstructor)),
              ),
              Layer.provide(RpcSerialization.layerJson),
            );
            return yield* Effect.gen(function* () {
              const client = yield* RpcClient.make(WsRpcGroup);
              if (name === "providers") {
                // Only the initial catalog is needed. Skip late editor and remote target discovery.
                const event = yield* client[WS_METHODS.subscribeServerConfig]({
                  workspaceSnapshotsOnDemand: true,
                }).pipe(Stream.runHead);
                if (Option.isNone(event) || event.value.type !== "snapshot") {
                  return yield* new UsageCommandError({
                    message: "The server did not return a provider catalog.",
                  });
                }
                return providerReport(event.value.config);
              }
              if (name === "limits") {
                // Hub limits are only on the opted-in config stream, not getConfig.
                const result = yield* client[WS_METHODS.subscribeServerConfig]({
                  usageLimitSources: true,
                }).pipe(
                  Stream.scan(
                    () => undefined as ServerConfigSnapshot | undefined,
                    (snapshot, event) => {
                      if (event.type === "snapshot") return event.config;
                      if (!snapshot) return snapshot;
                      if (event.type === "settingsUpdated")
                        return { ...snapshot, settings: event.payload.settings };
                      if (event.type === "providerStatuses")
                        return { ...snapshot, providers: event.payload.providers };
                      if (event.type === "usageLimitSourcesUpdated")
                        return { ...snapshot, usageLimitSources: event.payload.sources };
                      return snapshot;
                    },
                  ),
                  Stream.filter(
                    (snapshot) =>
                      snapshot !== undefined &&
                      (!snapshot.environment.capabilities.usageLimitSources ||
                        (snapshot.usageLimitSources !== undefined &&
                          Object.entries(snapshot.settings.usageLimitSources).every(
                            ([id, source]) =>
                              !source.enabled ||
                              snapshot.usageLimitSources?.some((value) => value.id === id),
                          ))),
                  ),
                  Stream.runHead,
                );
                const snapshot = Option.getOrUndefined(result);
                if (!snapshot)
                  return yield* new UsageCommandError({
                    message: "The server did not return a limits snapshot.",
                  });
                return limitsReport(snapshot, DateTime.formatIso(yield* DateTime.now));
              }
              const summary = yield* client[WS_METHODS.serverGetUsageSummary]({
                sinceDay,
                untilDay,
                timeZone: "UTC",
              });
              return usageReport(name, summary);
            }).pipe(
              Effect.scoped,
              Effect.provide(protocolLayer),
              Effect.timeout("30 seconds"),
              Effect.mapError((cause) =>
                isUsageCommandError(cause)
                  ? cause
                  : new UsageCommandError({
                      cause,
                      message:
                        "Could not read usage from the running T3 Code server. Check that it is running and up to date.",
                    }),
              ),
            );
          }),
        (session) => auth.revokeSession(session.sessionId).pipe(Effect.ignore({ log: true })),
      );
    }).pipe(
      Effect.provide(
        EnvironmentAuth.layerRuntime.pipe(
          Layer.provide(FetchHttpClient.layer),
          Layer.provide(ServerConfig.layer(config)),
        ),
      ),
      Effect.provideService(Logger.LogToStderr, true),
    );
    yield* Console.log(yield* encodeReport(report));
  },
  Effect.tapError((error) =>
    isUsageCommandError(error) ? Console.error(error.message) : Effect.void,
  ),
);

export const usageCommand = Command.make("usage").pipe(
  Command.withDescription(
    "Read usage and subscription limits as JSON from the running local server.",
  ),
  Command.withSubcommands([
    Command.make("providers", { baseDir: baseDirFlag }).pipe(
      Command.withDescription("List provider instances, model IDs and cached usage windows."),
      Command.withHandler((flags) => runUsage("providers", flags)),
    ),
    Command.make("limits", { baseDir: baseDirFlag }).pipe(
      Command.withDescription(
        "Read cached subscription limits, including their checked/reset times. Never consumes resets.",
      ),
      Command.withHandler((flags) => runUsage("limits", flags)),
    ),
    ...(["tokens", "cost"] as const).map((name) =>
      Command.make(name, {
        baseDir: baseDirFlag,
        since: Flag.String("since").pipe(
          Flag.withSchema(CalendarDay),
          Flag.withDescription("Inclusive first UTC day (YYYY-MM-DD). Defaults to today."),
          Flag.optional,
        ),
        until: Flag.String("until").pipe(
          Flag.withSchema(CalendarDay),
          Flag.withDescription("Inclusive last UTC day (YYYY-MM-DD). Defaults to today."),
          Flag.optional,
        ),
      }).pipe(
        Command.withDescription(
          name === "tokens"
            ? "Read token totals and per-model daily buckets."
            : "Read estimated API-equivalent cost, not subscription charges.",
        ),
        Command.withHandler((flags) => runUsage(name, flags)),
      ),
    ),
  ]),
);

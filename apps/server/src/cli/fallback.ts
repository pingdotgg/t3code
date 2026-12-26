import {
  AuthAccessReadScope,
  AuthOrchestrationReadScope,
  AuthProvidersManageScope,
  type AuthClientMetadata,
  type AuthClientSession,
} from "@t3tools/contracts/auth";
import { TrimmedNonEmptyString } from "@t3tools/contracts/baseSchemas";
import type { ProviderOptionSelection } from "@t3tools/contracts/model";
import { ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ProviderConsumeResetCreditInput,
  ServerProviderUsageWindow,
} from "@t3tools/contracts/providerUsageLimits";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import type { ServerConfig as ServerConfigSnapshot } from "@t3tools/contracts/server";
import {
  DEFAULT_PROVIDER_FALLBACK_POLICY,
  ProviderFallbackPolicy,
} from "@t3tools/contracts/settings";
import { UsageLimitSourceId } from "@t3tools/contracts/usageLimitSourceId";
import {
  collectHttpQuotaSources,
  collectLimitAccounts,
  collectLimitNotices,
  remainingPercent,
} from "@t3tools/shared/usageLimits";
import * as Console from "effect/Console";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Runtime from "effect/Runtime";
import * as Schema from "effect/Schema";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as Prompt from "effect/cli/Prompt";

import { baseDirFlag } from "./config.ts";
import {
  formatServiceRpcCause,
  isServiceRpcError,
  readAuthAccessSnapshot,
  readServerConfigWithUsageLimitSources,
  withServiceRpc,
} from "./serviceRpc.ts";

class FallbackCommandError extends Schema.TaggedError<FallbackCommandError>()(
  "FallbackCommandError",
  {
    message: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override readonly [Runtime.errorReported] = false;
}

const isFallbackCommandError = Schema.is(FallbackCommandError);

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const decodeJsonModelSelection = Schema.decodeUnknownEffect(Schema.fromJsonString(ModelSelection));
const decodeModelSelection = Schema.decodeUnknownEffect(ModelSelection);
const decodeProviderFallbackPolicy = Schema.decodeUnknownEffect(ProviderFallbackPolicy);

const FallbackPercentFlagSchema = Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 100 }));

const printJson = (value: unknown) => Console.log(encodeJson(value));

const reportFallbackErrors = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.tapError((error) =>
      isFallbackCommandError(error) || isServiceRpcError(error)
        ? Console.error(error.message)
        : Effect.void,
    ),
  );

const mapRpcFailure =
  (fallbackMessage: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.mapError((cause) =>
        isFallbackCommandError(cause) || isServiceRpcError(cause)
          ? cause
          : new FallbackCommandError({
              message: formatServiceRpcCause(cause, fallbackMessage),
              cause,
            }),
      ),
    );

/** Canonical device key matching the server's per-device fallback map. */
function authSessionDeviceKey(
  session: Pick<AuthClientSession, "proofKeyThumbprint" | "sessionId">,
): string {
  return session.proofKeyThumbprint ?? session.sessionId;
}

/**
 * Parses a fallback target from either `<provider>/<model>[,option=value,...]`
 * or a JSON `ModelSelection` object. Splitting on the first `/` preserves
 * slashes in model slugs (e.g. `opencode/anthropic/claude-sonnet-4`).
 */
export const parseFallbackTarget = Effect.fn("cli.fallback.parseTarget")(function* (raw: string) {
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return yield* new FallbackCommandError({
      message:
        "Empty --target value. Use <provider>/<model>[,option=value,...] or a JSON ModelSelection object.",
    });
  }
  if (trimmed.startsWith("{")) {
    return yield* decodeJsonModelSelection(trimmed).pipe(
      Effect.mapError(
        (cause) =>
          new FallbackCommandError({
            message: `Invalid JSON --target '${raw}'. Expected {"instanceId":"...","model":"...","options":[...]}.`,
            cause,
          }),
      ),
    );
  }
  const [targetPart = "", ...optionParts] = trimmed.split(",");
  const slashIndex = targetPart.indexOf("/");
  const instanceId = slashIndex < 0 ? "" : targetPart.slice(0, slashIndex).trim();
  const model = slashIndex < 0 ? "" : targetPart.slice(slashIndex + 1).trim();
  if (instanceId.length === 0 || model.length === 0) {
    return yield* new FallbackCommandError({
      message: `Invalid --target '${raw}'. Use <provider>/<model>[,option=value,...] or a JSON ModelSelection object.`,
    });
  }
  const options: Array<ProviderOptionSelection> = [];
  for (const part of optionParts) {
    const entry = part.trim();
    const separator = entry.indexOf("=");
    const id = separator < 0 ? "" : entry.slice(0, separator).trim();
    const rawValue = separator < 0 ? "" : entry.slice(separator + 1).trim();
    if (id.length === 0 || rawValue.length === 0) {
      return yield* new FallbackCommandError({
        message: `Invalid option '${part}' in --target '${raw}'. Use option=value.`,
      });
    }
    if (options.some((existing) => existing.id === id)) {
      return yield* new FallbackCommandError({
        message: `Duplicate option '${id}' in --target '${raw}'.`,
      });
    }
    options.push({
      id: TrimmedNonEmptyString.make(id),
      value:
        rawValue === "true"
          ? true
          : rawValue === "false"
            ? false
            : TrimmedNonEmptyString.make(rawValue),
    });
  }
  return yield* decodeModelSelection({
    instanceId,
    model,
    ...(options.length === 0 ? {} : { options }),
  }).pipe(
    Effect.mapError(
      (cause) =>
        new FallbackCommandError({
          message: `Invalid --target '${raw}'. Check provider instance id, model, and options.`,
          cause,
        }),
    ),
  );
});

export function formatFallbackTarget(selection: ModelSelection): string {
  const base = `${selection.instanceId}/${selection.model}`;
  if (!selection.options || selection.options.length === 0) return base;
  return `${base},${selection.options.map((option) => `${option.id}=${String(option.value)}`).join(",")}`;
}

const validateFallbackPolicy = Effect.fn("cli.fallback.validatePolicy")(function* (
  candidate: ProviderFallbackPolicy,
) {
  return yield* decodeProviderFallbackPolicy(candidate).pipe(
    Effect.mapError((cause) => {
      const detail = String(cause);
      const uniqueHint = detail.includes("unique")
        ? "Each provider and model pair in the fallback order must be unique."
        : detail.includes("32")
          ? "Fallback order may contain at most 32 targets."
          : "Invalid provider fallback policy.";
      return new FallbackCommandError({ message: uniqueHint, cause });
    }),
  );
});

function formatPolicyLines(policy: ProviderFallbackPolicy, indent = ""): ReadonlyArray<string> {
  const lines = [
    `${indent}Enabled: ${policy.enabled ? "yes" : "no"}`,
    `${indent}Switch below remaining: ${policy.switchBelowPercent}%`,
    `${indent}Minimum target remaining: ${policy.minimumTargetPercent}%`,
    `${indent}Auto-redeem reset credit: ${policy.autoRedeem ? "yes" : "no"}`,
    `${indent}Include main threads: ${policy.includeMainThreads ? "yes" : "no"}`,
  ];
  if (policy.order.length === 0) {
    lines.push(`${indent}Order: (none)`);
  } else {
    lines.push(`${indent}Order:`);
    for (const [index, target] of policy.order.entries()) {
      lines.push(`${indent}  ${index + 1}. ${formatFallbackTarget(target)}`);
    }
  }
  return lines;
}

function formatClientSummary(client: AuthClientMetadata | undefined): string {
  if (!client) return "unlabeled device";
  const parts = [
    client.label,
    client.deviceType !== "unknown" ? client.deviceType : undefined,
    client.os,
    client.browser,
  ].filter((part): part is string => typeof part === "string" && part.length > 0);
  return parts.length > 0 ? parts.join(" | ") : "unlabeled device";
}

const reportWindow = (window: ServerProviderUsageWindow) => ({
  ...window,
  remainingPercent: remainingPercent(window),
});

function buildQuotaReport(snapshot: ServerConfigSnapshot, readAt: string, refreshed: boolean) {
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
    cached: !refreshed,
    accounts: collectLimitAccounts(presentations).map((account) => ({
      id: account.key,
      driver: account.driver,
      displayName: account.displayName,
      email: account.email,
      plan: account.plan,
      sourceLabel: account.sourceLabel,
      instanceId:
        account.namedBy?.instanceId ??
        (account.redeem && "instanceId" in account.redeem.input
          ? account.redeem.input.instanceId
          : undefined),
      redeemTarget: account.redeem?.input ?? null,
      limits: {
        checkedAt: account.limits.checkedAt,
        windows: account.limits.windows.map(reportWindow),
        ...(account.limits.resetCredits
          ? {
              resetCredits: {
                availableCount: account.limits.resetCredits.availableCount,
                ...(account.limits.resetCredits.nextExpiresAt
                  ? { nextExpiresAt: account.limits.resetCredits.nextExpiresAt }
                  : {}),
                ...(account.limits.resetCredits.nextCreditId
                  ? { nextCreditId: account.limits.resetCredits.nextCreditId }
                  : {}),
                ...(account.limits.resetCredits.options
                  ? { options: account.limits.resetCredits.options }
                  : {}),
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

function formatRedeemHint(target: ProviderConsumeResetCreditInput | null): string | null {
  if (target === null) return null;
  if ("instanceId" in target) {
    return `t3 fallback redeem-credit --provider ${target.instanceId}${
      target.creditId ? ` --credit-id ${target.creditId}` : ""
    } --yes`;
  }
  return `t3 fallback redeem-credit --source ${target.sourceId} --account ${target.accountId} --credit-id ${target.creditId} --yes`;
}

const interactiveTerminal = () => Boolean(process.stdin.isTTY && process.stdout.isTTY);

const jsonFlag = Flag.Boolean("json").pipe(
  Flag.withDescription("Print JSON instead of text."),
  Flag.withDefault(false),
);

const deviceFlag = Flag.String("device").pipe(
  Flag.withSchema(TrimmedNonEmptyString),
  Flag.withDescription(
    "Device key (proofKeyThumbprint or sessionId; see `t3 fallback devices`). Omit to target the service-wide default.",
  ),
  Flag.optional,
);

const enabledFlag = Flag.Boolean("enabled").pipe(
  Flag.withDescription("Enable provider fallback. Turn off with --no-enabled."),
  Flag.optional,
);

const targetFlag = Flag.String("target").pipe(
  Flag.withDescription(
    "Ordered fallback target as <provider>/<model>[,option=value,...] or JSON ModelSelection. Repeat in priority order.",
  ),
  Flag.atLeast(0),
);

const switchBelowFlag = Flag.Int("switch-below").pipe(
  Flag.withSchema(FallbackPercentFlagSchema),
  Flag.withDescription("Switch away when remaining quota drops below this percent (0-100)."),
  Flag.optional,
);

const minTargetFlag = Flag.Int("min-target").pipe(
  Flag.withSchema(FallbackPercentFlagSchema),
  Flag.withDescription("Minimum remaining quota percent required on a fallback target (0-100)."),
  Flag.optional,
);

const autoRedeemFlag = Flag.Boolean("auto-redeem").pipe(
  Flag.withDescription(
    "Automatically redeem one available reset credit before switching. Turn off with --no-auto-redeem.",
  ),
  Flag.optional,
);

const includeMainThreadsFlag = Flag.Boolean("include-main-threads").pipe(
  Flag.withDescription(
    "Also apply fallback policy to primary threads (not only subagents). Turn off with --no-include-main-threads.",
  ),
  Flag.optional,
);

const showCommand = Command.make("show", {
  baseDir: baseDirFlag,
  device: deviceFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Show the service-wide provider fallback policy, or the effective policy for one --device.",
  ),
  Command.withHandler((flags) =>
    withServiceRpc(
      {
        baseDir: flags.baseDir,
        scopes: [AuthOrchestrationReadScope],
        clientLabel: "t3 fallback show",
        quietLogs: flags.json,
      },
      Effect.fn("cli.fallback.show")(function* (client) {
        const config = yield* client[WS_METHODS.serverGetConfig]({}).pipe(
          mapRpcFailure("Could not read server configuration."),
        );
        const servicePolicy = config.settings.providerFallback;
        const byDevice = config.settings.providerFallbackByDevice;

        if (Option.isSome(flags.device)) {
          const deviceKey = flags.device.value;
          const override = Object.hasOwn(byDevice, deviceKey) ? byDevice[deviceKey] : undefined;
          const effective = override ?? servicePolicy;
          const source = override !== undefined ? ("override" as const) : ("inherited" as const);
          if (flags.json) {
            return yield* printJson({
              scope: "device",
              deviceKey,
              source,
              policy: effective,
              override: override ?? null,
              servicePolicy,
            });
          }
          yield* Console.log(
            `Device ${deviceKey} (${source === "override" ? "device override" : "inherited from service-wide default"})`,
          );
          for (const line of formatPolicyLines(effective, "  ")) {
            yield* Console.log(line);
          }
          return;
        }

        if (flags.json) {
          return yield* printJson({
            scope: "service",
            policy: servicePolicy,
            devices: byDevice,
          });
        }
        yield* Console.log("Service-wide provider fallback policy:");
        for (const line of formatPolicyLines(servicePolicy, "  ")) {
          yield* Console.log(line);
        }
        const deviceEntries = Object.entries(byDevice);
        if (deviceEntries.length > 0) {
          yield* Console.log("\nDevice overrides:");
          for (const [deviceKey, policy] of deviceEntries) {
            yield* Console.log(`  ${deviceKey}:`);
            for (const line of formatPolicyLines(policy, "    ")) {
              yield* Console.log(line);
            }
          }
        }
      }),
    ).pipe(reportFallbackErrors),
  ),
);

const savePolicy = Effect.fn("cli.fallback.savePolicy")(function* (
  flags: {
    readonly baseDir: Option.Option<string>;
    readonly device: Option.Option<string>;
    readonly json: boolean;
    readonly clientLabel: string;
  },
  computePolicy: (
    config: ServerConfigSnapshot,
    basePolicy: ProviderFallbackPolicy,
  ) => Effect.Effect<ProviderFallbackPolicy, FallbackCommandError>,
) {
  return yield* withServiceRpc(
    {
      baseDir: flags.baseDir,
      scopes: [AuthOrchestrationReadScope, AuthProvidersManageScope],
      clientLabel: flags.clientLabel,
      quietLogs: flags.json,
    },
    Effect.fn("cli.fallback.savePolicy.rpc")(function* (client) {
      const config = yield* client[WS_METHODS.serverGetConfig]({}).pipe(
        mapRpcFailure("Could not read current server settings."),
      );
      const servicePolicy = config.settings.providerFallback;
      const byDevice = config.settings.providerFallbackByDevice;
      const basePolicy = Option.match(flags.device, {
        onNone: () => servicePolicy,
        onSome: (deviceKey) =>
          (Object.hasOwn(byDevice, deviceKey) ? byDevice[deviceKey] : undefined) ?? servicePolicy,
      });
      const nextPolicy = yield* validateFallbackPolicy(yield* computePolicy(config, basePolicy));
      const patch = Option.match(flags.device, {
        onNone: () => ({ providerFallback: nextPolicy }),
        onSome: (deviceKey) => ({ providerFallbackByDevice: { [deviceKey]: nextPolicy } }),
      });
      const updated = yield* client[WS_METHODS.serverUpdateSettings]({ patch }).pipe(
        mapRpcFailure("Could not update provider fallback settings."),
      );
      const savedPolicy = Option.match(flags.device, {
        onNone: () => updated.providerFallback,
        onSome: (deviceKey) =>
          (Object.hasOwn(updated.providerFallbackByDevice, deviceKey)
            ? updated.providerFallbackByDevice[deviceKey]
            : undefined) ?? nextPolicy,
      });
      if (flags.json) {
        return yield* printJson(
          Option.match(flags.device, {
            onNone: () => ({ scope: "service", policy: savedPolicy }),
            onSome: (deviceKey) => ({
              scope: "device",
              deviceKey,
              source: "override",
              policy: savedPolicy,
            }),
          }),
        );
      }
      yield* Console.log(
        Option.match(flags.device, {
          onNone: () => "Updated service-wide provider fallback policy:",
          onSome: (deviceKey) => `Updated provider fallback override for device ${deviceKey}:`,
        }),
      );
      for (const line of formatPolicyLines(savedPolicy, "  ")) {
        yield* Console.log(line);
      }
    }),
  );
});

const parseTargetListText = Effect.fn("cli.fallback.parseTargetListText")(function* (text: string) {
  const tokens = text
    .split(/\s+/)
    .map((token) => token.trim())
    .filter((token) => token.length > 0);
  return yield* Effect.forEach(tokens, parseFallbackTarget);
});

const setupCommand = Command.make("setup", {
  baseDir: baseDirFlag,
  device: deviceFlag,
  target: targetFlag,
  switchBelow: switchBelowFlag,
  minTarget: minTargetFlag,
  autoRedeem: autoRedeemFlag,
  includeMainThreads: includeMainThreadsFlag,
  enabled: enabledFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Set up and enable provider fallback with an ordered list of targets and quota thresholds.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const explicitTargets = yield* Effect.forEach(flags.target, parseFallbackTarget);
      const hasAnyFlag =
        flags.target.length > 0 ||
        Option.isSome(flags.switchBelow) ||
        Option.isSome(flags.minTarget) ||
        Option.isSome(flags.autoRedeem) ||
        Option.isSome(flags.includeMainThreads) ||
        Option.isSome(flags.enabled);

      if (!hasAnyFlag && interactiveTerminal() && !flags.json) {
        return yield* withServiceRpc(
          {
            baseDir: flags.baseDir,
            scopes: [AuthOrchestrationReadScope, AuthProvidersManageScope],
            clientLabel: "t3 fallback setup",
            quietLogs: false,
          },
          Effect.fn("cli.fallback.setup.interactive")(function* (client) {
            const config = yield* client[WS_METHODS.serverGetConfig]({}).pipe(
              mapRpcFailure("Could not read current server settings."),
            );
            const byDevice = config.settings.providerFallbackByDevice;
            const base = Option.match(flags.device, {
              onNone: () => config.settings.providerFallback,
              onSome: (deviceKey) =>
                (Object.hasOwn(byDevice, deviceKey) ? byDevice[deviceKey] : undefined) ??
                config.settings.providerFallback,
            });
            const available = config.providers
              .filter((provider) => provider.enabled && provider.installed)
              .map(
                (provider) =>
                  `${provider.instanceId}: ${provider.models
                    .slice(0, 4)
                    .map((model) => model.slug)
                    .join(", ")}`,
              );
            if (available.length > 0) {
              yield* Console.log("Available providers (sample models):");
              for (const line of available) yield* Console.log(`  ${line}`);
            }
            const defaultOrder = base.order.map(formatFallbackTarget).join(" ");
            const rawTargets = yield* Prompt.run(
              Prompt.String({
                message:
                  "Ordered targets (space-separated <provider>/<model>[,opt=val], highest priority first):",
                ...(defaultOrder.length > 0 ? { default: defaultOrder } : {}),
                validate: (value) =>
                  parseTargetListText(value).pipe(
                    Effect.flatMap((order) =>
                      order.length === 0
                        ? Effect.fail("Provide at least one <provider>/<model> target.")
                        : validateFallbackPolicy({ ...base, order }).pipe(
                            Effect.as(value),
                            Effect.mapError((error) => error.message),
                          ),
                    ),
                    Effect.mapError((error) => (typeof error === "string" ? error : error.message)),
                  ),
              }),
            );
            const order = yield* parseTargetListText(rawTargets);
            const switchBelowPercent = yield* Prompt.run(
              Prompt.Int({
                message: "Switch away when remaining quota drops below (%):",
                default: base.switchBelowPercent,
                min: 0,
                max: 100,
              }),
            );
            const minimumTargetPercent = yield* Prompt.run(
              Prompt.Int({
                message: "Minimum remaining quota required on target (%):",
                default: base.minimumTargetPercent,
                min: 0,
                max: 100,
              }),
            );
            const autoRedeem = yield* Prompt.run(
              Prompt.Confirm({
                message: "Automatically redeem one available reset credit before switching?",
                initial: base.autoRedeem,
              }),
            );
            const includeMainThreads = yield* Prompt.run(
              Prompt.Confirm({
                message: "Also apply provider fallback to primary/main threads?",
                initial: base.includeMainThreads,
              }),
            );
            const enabled = yield* Prompt.run(
              Prompt.Confirm({
                message: "Enable provider fallback now?",
                initial: true,
              }),
            );
            const nextPolicy = yield* validateFallbackPolicy({
              enabled,
              order,
              switchBelowPercent,
              minimumTargetPercent,
              autoRedeem,
              includeMainThreads,
            });
            const patch = Option.match(flags.device, {
              onNone: () => ({ providerFallback: nextPolicy }),
              onSome: (deviceKey) => ({ providerFallbackByDevice: { [deviceKey]: nextPolicy } }),
            });
            const updated = yield* client[WS_METHODS.serverUpdateSettings]({ patch }).pipe(
              mapRpcFailure("Could not save provider fallback settings."),
            );
            const saved = Option.match(flags.device, {
              onNone: () => updated.providerFallback,
              onSome: (deviceKey) => updated.providerFallbackByDevice[deviceKey] ?? nextPolicy,
            });
            yield* Console.log(
              Option.match(flags.device, {
                onNone: () => "Saved service-wide provider fallback policy:",
                onSome: (deviceKey) => `Saved provider fallback override for device ${deviceKey}:`,
              }),
            );
            for (const line of formatPolicyLines(saved, "  ")) {
              yield* Console.log(line);
            }
          }),
        );
      }

      if (explicitTargets.length > 0) {
        // Validate duplicates and target cap before touching the server.
        yield* validateFallbackPolicy({
          ...DEFAULT_PROVIDER_FALLBACK_POLICY,
          order: explicitTargets,
        });
      }

      return yield* savePolicy(
        {
          baseDir: flags.baseDir,
          device: flags.device,
          json: flags.json,
          clientLabel: "t3 fallback setup",
        },
        Effect.fnUntraced(function* (_config, base) {
          const order = explicitTargets.length > 0 ? explicitTargets : base.order;
          if (order.length === 0) {
            return yield* new FallbackCommandError({
              message:
                "Pass at least one --target <provider>/<model>[,option=value,...] to set up provider fallback.",
            });
          }
          return {
            enabled: Option.getOrElse(flags.enabled, () => true),
            order,
            switchBelowPercent: Option.getOrElse(flags.switchBelow, () => base.switchBelowPercent),
            minimumTargetPercent: Option.getOrElse(
              flags.minTarget,
              () => base.minimumTargetPercent,
            ),
            autoRedeem: Option.getOrElse(flags.autoRedeem, () => base.autoRedeem),
            includeMainThreads: Option.getOrElse(
              flags.includeMainThreads,
              () => base.includeMainThreads,
            ),
          };
        }),
      );
    }).pipe(reportFallbackErrors),
  ),
);

const setCommand = Command.make("set", {
  baseDir: baseDirFlag,
  device: deviceFlag,
  enabled: enabledFlag,
  target: targetFlag,
  clearOrder: Flag.Boolean("clear-order").pipe(
    Flag.withDescription("Clear the ordered fallback target list."),
    Flag.withDefault(false),
  ),
  switchBelow: switchBelowFlag,
  minTarget: minTargetFlag,
  autoRedeem: autoRedeemFlag,
  includeMainThreads: includeMainThreadsFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Update one or more fields on the service-wide fallback policy or a --device override.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      if (flags.clearOrder && flags.target.length > 0) {
        return yield* new FallbackCommandError({
          message: "Cannot combine --clear-order with --target.",
        });
      }
      const hasChanges =
        Option.isSome(flags.enabled) ||
        flags.target.length > 0 ||
        flags.clearOrder ||
        Option.isSome(flags.switchBelow) ||
        Option.isSome(flags.minTarget) ||
        Option.isSome(flags.autoRedeem) ||
        Option.isSome(flags.includeMainThreads);
      if (!hasChanges) {
        return yield* new FallbackCommandError({
          message:
            "Specify at least one field to update (--enabled/--no-enabled, --target, --clear-order, --switch-below, --min-target, --auto-redeem/--no-auto-redeem, --include-main-threads/--no-include-main-threads).",
        });
      }
      const parsedTargets = yield* Effect.forEach(flags.target, parseFallbackTarget);
      if (parsedTargets.length > 0) {
        yield* validateFallbackPolicy({
          ...DEFAULT_PROVIDER_FALLBACK_POLICY,
          order: parsedTargets,
        });
      }
      return yield* savePolicy(
        {
          baseDir: flags.baseDir,
          device: flags.device,
          json: flags.json,
          clientLabel: "t3 fallback set",
        },
        (_config, base) =>
          Effect.succeed({
            enabled: Option.getOrElse(flags.enabled, () => base.enabled),
            order: flags.clearOrder ? [] : parsedTargets.length > 0 ? parsedTargets : base.order,
            switchBelowPercent: Option.getOrElse(flags.switchBelow, () => base.switchBelowPercent),
            minimumTargetPercent: Option.getOrElse(
              flags.minTarget,
              () => base.minimumTargetPercent,
            ),
            autoRedeem: Option.getOrElse(flags.autoRedeem, () => base.autoRedeem),
            includeMainThreads: Option.getOrElse(
              flags.includeMainThreads,
              () => base.includeMainThreads,
            ),
          }),
      );
    }).pipe(reportFallbackErrors),
  ),
);

const disableCommand = Command.make("disable", {
  baseDir: baseDirFlag,
  device: deviceFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Disable provider fallback while keeping the saved target order and thresholds.",
  ),
  Command.withHandler((flags) =>
    savePolicy(
      {
        baseDir: flags.baseDir,
        device: flags.device,
        json: flags.json,
        clientLabel: "t3 fallback disable",
      },
      (_config, base) => Effect.succeed({ ...base, enabled: false }),
    ).pipe(reportFallbackErrors),
  ),
);

const resetCommand = Command.make("reset", {
  baseDir: baseDirFlag,
  device: deviceFlag,
  allDevices: Flag.Boolean("all-devices").pipe(
    Flag.withDescription(
      "Also remove every per-device override when resetting the service default.",
    ),
    Flag.withDefault(false),
  ),
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Reset the service-wide fallback policy to defaults, or remove a --device override so it inherits the service default.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      if (Option.isSome(flags.device) && flags.allDevices) {
        return yield* new FallbackCommandError({
          message: "Cannot combine --device with --all-devices.",
        });
      }
      return yield* withServiceRpc(
        {
          baseDir: flags.baseDir,
          scopes: [AuthOrchestrationReadScope, AuthProvidersManageScope],
          clientLabel: "t3 fallback reset",
          quietLogs: flags.json,
        },
        Effect.fn("cli.fallback.reset")(function* (client) {
          if (Option.isSome(flags.device)) {
            const deviceKey = flags.device.value;
            const updated = yield* client[WS_METHODS.serverUpdateSettings]({
              patch: { providerFallbackByDevice: { [deviceKey]: null } },
            }).pipe(mapRpcFailure("Could not clear device fallback override."));
            if (flags.json) {
              return yield* printJson({
                scope: "device",
                deviceKey,
                source: "inherited",
                policy: updated.providerFallback,
                override: null,
              });
            }
            yield* Console.log(
              `Cleared device override for ${deviceKey}; it now inherits the service-wide fallback policy:`,
            );
            for (const line of formatPolicyLines(updated.providerFallback, "  ")) {
              yield* Console.log(line);
            }
            return;
          }

          let deviceRemovals: Record<string, null> | undefined;
          if (flags.allDevices) {
            const config = yield* client[WS_METHODS.serverGetConfig]({}).pipe(
              mapRpcFailure("Could not read current server settings."),
            );
            const keys = Object.keys(config.settings.providerFallbackByDevice);
            if (keys.length > 0) {
              deviceRemovals = Object.fromEntries(keys.map((key) => [key, null]));
            }
          }
          const updated = yield* client[WS_METHODS.serverUpdateSettings]({
            patch: {
              providerFallback: DEFAULT_PROVIDER_FALLBACK_POLICY,
              ...(deviceRemovals === undefined ? {} : { providerFallbackByDevice: deviceRemovals }),
            },
          }).pipe(mapRpcFailure("Could not reset provider fallback settings."));
          if (flags.json) {
            return yield* printJson({
              scope: "service",
              policy: updated.providerFallback,
              devices: updated.providerFallbackByDevice,
            });
          }
          yield* Console.log(
            flags.allDevices
              ? "Reset service-wide provider fallback policy and cleared all device overrides:"
              : "Reset service-wide provider fallback policy to defaults:",
          );
          for (const line of formatPolicyLines(updated.providerFallback, "  ")) {
            yield* Console.log(line);
          }
        }),
      );
    }).pipe(reportFallbackErrors),
  ),
);

const devicesCommand = Command.make("devices", {
  baseDir: baseDirFlag,
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "List device keys (proofKeyThumbprint ?? sessionId) for per-device fallback overrides.",
  ),
  Command.withHandler((flags) =>
    withServiceRpc(
      {
        baseDir: flags.baseDir,
        scopes: [AuthOrchestrationReadScope, AuthAccessReadScope],
        clientLabel: "t3 fallback devices",
        quietLogs: flags.json,
      },
      Effect.fn("cli.fallback.devices")(function* (client) {
        const [config, access] = yield* Effect.all([
          client[WS_METHODS.serverGetConfig]({}).pipe(
            mapRpcFailure("Could not read server configuration."),
          ),
          readAuthAccessSnapshot(client).pipe(
            mapRpcFailure("Could not read connected auth sessions."),
          ),
        ]);
        const servicePolicy = config.settings.providerFallback;
        const byDevice = config.settings.providerFallbackByDevice;

        interface DeviceRow {
          readonly deviceKey: string;
          label: string;
          connected: boolean;
          proofKeyThumbprint: string | null;
          readonly sessionIds: Array<string>;
          readonly source: "override" | "inherited";
          readonly policy: ProviderFallbackPolicy;
        }

        const rows = new Map<string, DeviceRow>();
        const ensureRow = (deviceKey: string, label: string, proofKeyThumbprint: string | null) => {
          const existing = rows.get(deviceKey);
          if (existing) return existing;
          const override = Object.hasOwn(byDevice, deviceKey) ? byDevice[deviceKey] : undefined;
          const row: DeviceRow = {
            deviceKey,
            label,
            connected: false,
            proofKeyThumbprint,
            sessionIds: [],
            source: override !== undefined ? "override" : "inherited",
            policy: override ?? servicePolicy,
          };
          rows.set(deviceKey, row);
          return row;
        };

        for (const session of access.clientSessions) {
          if (session.current) continue;
          const key = authSessionDeviceKey(session);
          const row = ensureRow(
            key,
            formatClientSummary(session.client),
            session.proofKeyThumbprint ?? null,
          );
          if (session.connected) row.connected = true;
          if (!row.sessionIds.includes(session.sessionId)) row.sessionIds.push(session.sessionId);
          if (row.label === "unlabeled device") row.label = formatClientSummary(session.client);
        }
        for (const device of access.connectDevices ?? []) {
          const row = ensureRow(
            device.proofKeyThumbprint,
            formatClientSummary(device.client),
            device.proofKeyThumbprint,
          );
          if (row.label === "unlabeled device") row.label = formatClientSummary(device.client);
        }
        for (const deviceKey of Object.keys(byDevice)) {
          ensureRow(deviceKey, "saved override", null);
        }

        const listed = [...rows.values()];
        if (flags.json) {
          return yield* printJson({ devices: listed });
        }
        if (listed.length === 0) {
          yield* Console.log("No client sessions or device fallback overrides found.");
          return;
        }
        for (const device of listed) {
          const state = device.connected ? "connected" : "offline";
          const policyStatus =
            device.source === "override"
              ? `override (${device.policy.enabled ? "enabled" : "disabled"}, ${device.policy.order.length} target(s))`
              : "inherited";
          yield* Console.log(
            `${device.deviceKey}  ${state.padEnd(9)}  ${policyStatus}  ${device.label}`,
          );
        }
      }),
    ).pipe(reportFallbackErrors),
  ),
);

const quotaCommand = Command.make("quota", {
  baseDir: baseDirFlag,
  refresh: Flag.Boolean("refresh").pipe(
    Flag.withDescription("Ask the server to refresh usage limits before printing."),
    Flag.withDefault(false),
  ),
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Inspect current provider quota remaining percentages and available reset credits. Never spends credits.",
  ),
  Command.withHandler((flags) =>
    withServiceRpc(
      {
        baseDir: flags.baseDir,
        scopes: [AuthOrchestrationReadScope],
        clientLabel: "t3 fallback quota",
        quietLogs: flags.json,
        includeHttpUsageLimitSources: true,
      },
      Effect.fn("cli.fallback.quota")(function* (client) {
        if (flags.refresh) {
          yield* client[WS_METHODS.serverRefreshProviders]({
            limitsOnly: true,
            fresh: true,
            omitProviders: true,
          }).pipe(mapRpcFailure("Could not refresh provider usage limits."));
        }
        const snapshot = yield* readServerConfigWithUsageLimitSources(client).pipe(
          mapRpcFailure("Could not read provider quota from the running T3 Code server."),
        );
        const report = buildQuotaReport(
          snapshot,
          DateTime.formatIso(yield* DateTime.now),
          flags.refresh,
        );
        if (flags.json) {
          return yield* printJson(report);
        }
        if (report.accounts.length === 0 && report.quotaSources.length === 0) {
          yield* Console.log("No provider quota data available.");
        }
        for (const account of report.accounts) {
          const heading = [
            account.displayName ?? account.email ?? account.id,
            account.instanceId ? `[${account.instanceId}]` : undefined,
            account.plan,
            account.sourceLabel ? `(${account.sourceLabel})` : undefined,
          ]
            .filter((part): part is string => typeof part === "string" && part.length > 0)
            .join(" ");
          yield* Console.log(heading);
          for (const window of account.limits.windows) {
            const resetPart = window.resetsAt ? `  resets ${window.resetsAt}` : "";
            yield* Console.log(
              `  ${window.label} (${window.kind}): ${window.remainingPercent}% remaining (${window.usedPercent}% used)${resetPart}`,
            );
          }
          const credits = account.limits.resetCredits;
          if (credits) {
            const expiresPart = credits.nextExpiresAt
              ? `  next expires ${credits.nextExpiresAt}`
              : "";
            yield* Console.log(
              `  Reset credits available: ${credits.availableCount}${expiresPart}`,
            );
            for (const option of credits.options ?? []) {
              yield* Console.log(
                `    credit ${option.creditId}: ${option.label} (${option.availableCount} available) - ${option.description}`,
              );
            }
            if (credits.availableCount > 0) {
              const hint = formatRedeemHint(account.redeemTarget);
              if (hint !== null) yield* Console.log(`    Redeem with: ${hint}`);
            }
          }
        }
        for (const source of report.quotaSources) {
          yield* Console.log(`Quota source: ${source.label} (${source.id})`);
          for (const account of source.accounts ?? []) {
            yield* Console.log(`  ${account.label}`);
            for (const window of account.windows) {
              yield* Console.log(
                `    ${window.label} (${window.kind}): ${window.remainingPercent}% remaining (${window.usedPercent}% used)`,
              );
            }
          }
        }
        for (const notice of report.notices) {
          yield* Console.log(`Notice: ${notice}`);
        }
      }),
    ).pipe(reportFallbackErrors),
  ),
);

const redeemCreditCommand = Command.make("redeem-credit", {
  baseDir: baseDirFlag,
  provider: Flag.String("provider").pipe(
    Flag.withSchema(ProviderInstanceId),
    Flag.withDescription("Provider instance id to redeem a banked reset credit on."),
    Flag.optional,
  ),
  source: Flag.String("source").pipe(
    Flag.withSchema(UsageLimitSourceId),
    Flag.withDescription(
      "Usage limit source id for hub credit redemption. Use with --account and --credit-id.",
    ),
    Flag.optional,
  ),
  account: Flag.String("account").pipe(
    Flag.withSchema(TrimmedNonEmptyString),
    Flag.withDescription(
      "Account id on the usage limit source. Use with --source and --credit-id.",
    ),
    Flag.optional,
  ),
  creditId: Flag.String("credit-id").pipe(
    Flag.withSchema(TrimmedNonEmptyString),
    Flag.withDescription(
      "Specific reset credit id to redeem (optional for --provider, required for --source).",
    ),
    Flag.optional,
  ),
  yes: Flag.Boolean("yes").pipe(
    Flag.withAlias("y"),
    Flag.withDescription("Confirm spending one reset credit."),
    Flag.withDefault(false),
  ),
  json: jsonFlag,
}).pipe(
  Command.withDescription(
    "Explicitly redeem one banked reset credit via provider.consumeResetCredit. Requires --yes.",
  ),
  Command.withHandler((flags) =>
    Effect.gen(function* () {
      const hasProvider = Option.isSome(flags.provider);
      const hasHub = Option.isSome(flags.source) || Option.isSome(flags.account);
      if (hasProvider && hasHub) {
        return yield* new FallbackCommandError({
          message: "Use either --provider or --source with --account, not both.",
        });
      }
      if (!hasProvider && !hasHub) {
        return yield* new FallbackCommandError({
          message:
            "Specify --provider <instanceId> (optional --credit-id) or --source <sourceId> --account <accountId> --credit-id <creditId>.",
        });
      }
      let payload: ProviderConsumeResetCreditInput;
      if (hasProvider) {
        payload = {
          instanceId: flags.provider.value,
          ...(Option.isSome(flags.creditId) ? { creditId: flags.creditId.value } : {}),
        };
      } else {
        if (
          Option.isNone(flags.source) ||
          Option.isNone(flags.account) ||
          Option.isNone(flags.creditId)
        ) {
          return yield* new FallbackCommandError({
            message:
              "Hub reset credit redemption requires --source <sourceId>, --account <accountId>, and --credit-id <creditId>.",
          });
        }
        payload = {
          sourceId: flags.source.value,
          accountId: flags.account.value,
          creditId: flags.creditId.value,
        };
      }
      if (!flags.yes) {
        return yield* new FallbackCommandError({
          message:
            "Spending a reset credit cannot be undone. Check available credits with `t3 fallback quota`, then pass --yes to confirm.",
        });
      }

      return yield* withServiceRpc(
        {
          baseDir: flags.baseDir,
          scopes: [AuthProvidersManageScope],
          clientLabel: "t3 fallback redeem-credit",
          quietLogs: flags.json,
        },
        Effect.fn("cli.fallback.redeemCredit")(function* (client) {
          const result = yield* client[WS_METHODS.providerConsumeResetCredit](payload).pipe(
            mapRpcFailure("Could not redeem reset credit."),
          );
          if (flags.json) {
            return yield* printJson({ target: payload, ...result });
          }
          const summary =
            result.outcome === "reset"
              ? "Reset credit redeemed."
              : result.outcome === "nothingToReset"
                ? "No reset needed; quota is not exhausted."
                : result.outcome === "noCredit"
                  ? "No reset credit available."
                  : "That reset credit was already redeemed.";
          yield* Console.log(summary);
          if (result.warning) {
            yield* Console.error(`Warning: ${result.warning}`);
          }
        }),
      );
    }).pipe(reportFallbackErrors),
  ),
);

export const fallbackCommand = Command.make("fallback").pipe(
  Command.withDescription(
    "Configure provider fallback order, quota thresholds, reset credits, and per-device overrides.",
  ),
  Command.withSubcommands([
    showCommand,
    setupCommand,
    setCommand,
    disableCommand,
    resetCommand,
    devicesCommand,
    quotaCommand,
    redeemCreditCommand,
  ]),
);

import type * as EffectAcpSchema from "effect-acp/compat";
import {
  type ModelSelection,
  type ProviderOptionDescriptor,
  ProviderDriverKind,
  type RuntimeMode,
} from "@t3tools/contracts";
import type { FxSettings } from "../settings.ts";
import { getModelSelectionStringOptionValue } from "@t3tools/shared/model";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as EffectAcpErrors from "effect-acp/errors";

import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import { collectSessionConfigOptionValues } from "@t3tools/provider-acp/server/runtimeModel";
import {
  acpPermissionDisposition,
  type AcpPermissionDisposition,
} from "@t3tools/provider-acp/server/clientPolicy";
import { makeProviderFailure } from "@t3tools/provider-core/server/failure";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

export const FX_DRIVER_KIND = ProviderDriverKind.make("fx");
/** T3's slug for "Default": the model `fx status` reports, never an fx model id. */
export const FX_DEFAULT_MODEL_SLUG = "default";
const FX_PROVIDER_CONFIG_ID = "provider";
const FX_MODEL_CONFIG_ID = "model";
export const FX_MODE_CONFIG_ID = "mode";
const FX_EFFORT_CONFIG_ID = "effort";
const FX_DEFAULT_EFFORT = "medium";

const FX_EFFORT_LABELS = {
  auto: "Auto",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
} as const;

export const FX_EFFORT_OPTION_DESCRIPTOR: ProviderOptionDescriptor = {
  id: FX_EFFORT_CONFIG_ID,
  label: "Effort",
  type: "select",
  options: Object.entries(FX_EFFORT_LABELS).map(([id, label]) => ({
    id,
    label,
    ...(id === FX_DEFAULT_EFFORT ? { isDefault: true } : {}),
  })),
};

/** Every fx offers these; the provider snapshot adds Full access where `fx status` lists `full-access`. */
export const FX_SUPPORTED_RUNTIME_MODES = [
  "approval-required",
  "auto",
] as const satisfies ReadonlyArray<RuntimeMode>;
/** fx 0.0.14+; fx 0.0.13 has no such mode. */
export const FX_FULL_ACCESS_MODE_ID = "full-access";
/** fx 0.0.13 answers a cancelled prompt with `stopReason: cancelled`. */
export const FX_ACP_CANCEL_BEHAVIOR = "wait-for-prompt" as const;
/** fx inherits the user's `~/.fx/mcp.json` servers only when session setup asks for them. */
export const FX_SESSION_META = { fx: { profileMcpServers: true } };

const isCancelledFxCommand = Schema.is(
  Schema.Struct({
    update: Schema.Struct({
      command_result: Schema.Struct({
        exit_code: Schema.Null,
        signal: Schema.Null,
        timed_out: Schema.Literal(false),
        termination_indeterminate: Schema.Literal(true),
      }),
    }),
  }),
);
const decodeFxToolUpdate = Schema.decodeUnknownOption(
  Schema.Struct({
    update: Schema.Struct({ content: Schema.Array(Schema.Unknown) }),
  }),
);
const decodeFxContentText = Schema.decodeUnknownOption(
  Schema.Struct({ content: Schema.Struct({ text: Schema.String }) }),
);
const decodeFxCancelledError = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      error: Schema.Union([
        Schema.Struct({ details: Schema.Struct({ error: Schema.Literal("Cancelled") }) }),
        Schema.Struct({ code: Schema.Literal("Cancelled") }),
      ]),
    }),
  ),
);

export function fxToolCallWasCancelled(payload: unknown): boolean {
  const update = decodeFxToolUpdate(payload);
  const texts = Option.isSome(update)
    ? update.value.update.content.map(
        (item) => Option.getOrUndefined(decodeFxContentText(item))?.content.text,
      )
    : [];
  const firstText = texts[0];
  if (
    firstText !== undefined &&
    (/^Cancelled\.?$/.test(firstText) || Option.isSome(decodeFxCancelledError(firstText)))
  ) {
    return true;
  }
  // fx also uses indeterminate status for real failures, whose error JSON can be clipped.
  return (
    isCancelledFxCommand(payload) &&
    texts.every((text) => text === undefined || !/^\s*\{\s*"error"\s*:/.test(text))
  );
}

/**
 * Supervised runs fx's `ask` mode, Auto its automatic review and Full access
 * its `full-access`. An explicit approval or sandbox policy runs `ask`, so it
 * never launches a mode that performs writes the policy meant to confine.
 */
export function fxSessionModeForPolicy(
  policy: ProviderAdapter.ProviderAdapterV2RuntimePolicy,
): "ask" | "auto" | typeof FX_FULL_ACCESS_MODE_ID {
  if (policy.approvalPolicy !== undefined || policy.sandboxPolicy !== undefined) return "ask";
  switch (policy.runtimeMode) {
    case "auto":
      return "auto";
    case "full-access":
      return FX_FULL_ACCESS_MODE_ID;
    default:
      return "ask";
  }
}

/**
 * In automatic review fx asks only about what it refused itself, so every
 * prompt reaches the user. Full access answers by the shared ACP policy.
 */
export function fxPermissionDisposition(
  policy: ProviderAdapter.ProviderAdapterV2RuntimePolicy,
  request: EffectAcpSchema.RequestPermissionRequest,
): AcpPermissionDisposition {
  switch (fxSessionModeForPolicy(policy)) {
    case "auto":
      return "ask";
    case FX_FULL_ACCESS_MODE_ID:
      return acpPermissionDisposition(policy, request);
    case "ask":
      return acpPermissionDisposition({ ...policy, runtimeMode: "approval-required" }, request);
  }
}

/**
 * fx's id for a requested mode, first advertised match wins. fx 0.0.13 calls
 * automatic review `code`; fx after vercel-labs/fx#1189 calls it `auto`.
 * `code` is also accepted as a request because the shared plan restore
 * passes a session's saved mode id back.
 */
function fxModeId(requested: string, advertised: ReadonlyArray<string>): string | undefined {
  const candidates =
    requested === "ask" || requested === FX_FULL_ACCESS_MODE_ID
      ? [requested]
      : requested === "auto" || requested === "code"
        ? ["auto", "code"]
        : [];
  return candidates.find((id) => advertised.includes(id));
}

/**
 * fx 0.0.13 reports `ask` on a new or loaded session but enforces its saved
 * default until a client writes the mode, and the runtime skips writes that
 * match the reported mode. So the first write after start or load always goes
 * out. A mode fx does not advertise fails before anything is sent.
 */
export function withFxSessionMode(
  runtime: AcpSessionRuntime.AcpSessionRuntime["Service"],
): AcpSessionRuntime.AcpSessionRuntime["Service"] {
  let pendingSessionId: string | undefined;
  const activated = <E, R>(
    effect: Effect.Effect<AcpSessionRuntime.AcpSessionRuntimeStartResult, E, R>,
  ) =>
    effect.pipe(
      Effect.tap((result) =>
        Effect.sync(() => {
          pendingSessionId = result.sessionId;
        }),
      ),
    );
  return {
    ...runtime,
    start: () => activated(runtime.start()),
    loadSession: (sessionId, options) => activated(runtime.loadSession(sessionId, options)),
    resumeSession: (sessionId, options) => activated(runtime.resumeSession(sessionId, options)),
    forkSession: (sessionId, options) => activated(runtime.forkSession(sessionId, options)),
    setMode: Effect.fn("setFxMode")(function* (requested) {
      const state = yield* runtime.getModeState;
      const advertised = state?.availableModes.map((mode) => mode.id) ?? [];
      const target = fxModeId(requested, advertised);
      if (target === undefined) {
        return yield* new EffectAcpErrors.AcpRequestError({
          code: -32602,
          errorMessage: `fx cannot run in mode "${requested}"; it advertises ${advertised.join(", ") || "no modes"}.`,
          data: {
            configId: FX_MODE_CONFIG_ID,
            allowedValues: advertised,
            receivedValue: requested,
          },
        });
      }
      const sessionId = pendingSessionId;
      if (sessionId === undefined || state?.currentModeId !== target) {
        const response = yield* runtime.setMode(target);
        pendingSessionId = undefined;
        return response;
      }
      yield* runtime.request("session/set_config_option", {
        sessionId,
        configId: FX_MODE_CONFIG_ID,
        value: target,
      });
      // Only a write fx took counts, so a retried setup sends it again.
      pendingSessionId = undefined;
      return {};
    }),
  };
}

/** A model on one fx backend (`gateway`, `codex`, `grok`, or a configured endpoint's id). */
export interface FxModelChoice {
  readonly backend: string | undefined;
  readonly model: string;
}

/** fx backend ids never contain `:`, so the first one ends the backend. */
export const fxModelSlug = (backend: string, model: string) => `${backend}:${model}`;

/** A slug without a known backend is a model id for the session's current backend. */
function parseFxModelSlug(slug: string, backends: ReadonlyArray<string>): FxModelChoice {
  const separator = slug.indexOf(":");
  const backend = separator > 0 ? slug.slice(0, separator) : undefined;
  return backend !== undefined && backends.includes(backend)
    ? { backend, model: slug.slice(separator + 1) }
    : { backend: undefined, model: slug };
}

const selectOption = (
  options: ReadonlyArray<EffectAcpSchema.SessionConfigOption>,
  id: string,
): Extract<EffectAcpSchema.SessionConfigOption, { type: "select" }> | undefined => {
  const option = options.find((entry) => entry.id === id);
  return option?.type === "select" ? option : undefined;
};

/** fx's model catalog changes with its backend, so it must be read after the provider write. */
export const applyFxModelSelection = Effect.fn("applyFxModelSelection")(function* (
  runtime: Pick<
    AcpSessionRuntime.AcpSessionRuntime["Service"],
    "getConfigOptions" | "setConfigOption"
  >,
  modelSelection: ModelSelection,
  defaultChoice: Effect.Effect<FxModelChoice | undefined> | undefined,
): Effect.fn.Return<string | undefined, EffectAcpErrors.AcpError> {
  const originalOptions = yield* runtime.getConfigOptions;
  const backendOption = selectOption(originalOptions, FX_PROVIDER_CONFIG_ID);
  const originalBackend = backendOption?.currentValue;
  const originalModel = selectOption(originalOptions, FX_MODEL_CONFIG_ID)?.currentValue;
  const requested = modelSelection.model.trim();
  const isDefault = requested.length === 0 || requested === FX_DEFAULT_MODEL_SLUG;
  const target = isDefault
    ? defaultChoice && (yield* defaultChoice)
    : parseFxModelSlug(
        requested,
        backendOption ? collectSessionConfigOptionValues(backendOption) : [],
      );
  const canSelectBackend =
    target?.backend === undefined ||
    (backendOption !== undefined &&
      (target.backend === backendOption.currentValue ||
        collectSessionConfigOptionValues(backendOption).includes(target.backend)));
  const changingBackend =
    target?.backend !== undefined &&
    backendOption !== undefined &&
    canSelectBackend &&
    target.backend !== backendOption.currentValue;
  return yield* Effect.gen(function* () {
    if (changingBackend && target?.backend !== undefined) {
      yield* runtime.setConfigOption(FX_PROVIDER_CONFIG_ID, target.backend);
    }
    const modelOption = selectOption(yield* runtime.getConfigOptions, FX_MODEL_CONFIG_ID);
    const current = modelOption?.currentValue;
    if (target === undefined || target.model === current) return current;
    if (isDefault && !canSelectBackend) return current;
    if (
      isDefault &&
      (modelOption === undefined ||
        !collectSessionConfigOptionValues(modelOption).includes(target.model))
    ) {
      return yield* new EffectAcpErrors.AcpRequestError({
        code: -32602,
        errorMessage: "The default fx model is unavailable on its configured backend.",
        data: { configId: FX_MODEL_CONFIG_ID },
      });
    }
    yield* runtime.setConfigOption(FX_MODEL_CONFIG_ID, target.model, { allowUnlistedValue: true });
    return target.model;
  }).pipe(
    Effect.onError(() => {
      if (!changingBackend || originalBackend === undefined) return Effect.void;
      return Effect.gen(function* () {
        yield* runtime.setConfigOption(FX_PROVIDER_CONFIG_ID, originalBackend);
        const restoredModel = selectOption(yield* runtime.getConfigOptions, FX_MODEL_CONFIG_ID);
        if (originalModel !== undefined && restoredModel?.currentValue !== originalModel) {
          yield* runtime.setConfigOption(FX_MODEL_CONFIG_ID, originalModel, {
            allowUnlistedValue: true,
          });
        }
      }).pipe(Effect.ignoreCause({ log: true }));
    }),
  );
});

/** The shared option loop writes a stored effort; a thread without one starts at medium. */
export const applyFxEffortDefault = Effect.fn("applyFxEffortDefault")(function* (
  runtime: AcpSessionRuntime.AcpSessionRuntime["Service"],
  modelSelection: ModelSelection,
): Effect.fn.Return<void, EffectAcpErrors.AcpError> {
  if (getModelSelectionStringOptionValue(modelSelection, FX_EFFORT_CONFIG_ID)) return;
  const option = (yield* runtime.getConfigOptions).find(
    (entry) => entry.id === FX_EFFORT_CONFIG_ID && entry.type === "select",
  );
  if (
    option !== undefined &&
    collectSessionConfigOptionValues(option).includes(FX_DEFAULT_EFFORT)
  ) {
    yield* runtime.setConfigOption(FX_EFFORT_CONFIG_ID, FX_DEFAULT_EFFORT);
  }
});

interface FxAcpRuntimeInput extends Omit<
  AcpSessionRuntime.AcpSessionRuntimeOptions,
  "authMethodId" | "spawn" | "cancelBehavior"
> {
  readonly fxSettings: Pick<FxSettings, "binaryPath">;
  readonly environment?: NodeJS.ProcessEnv;
}

export const makeFxAcpRuntime = Effect.fn("makeFxAcpRuntime")(function* (
  input: FxAcpRuntimeInput,
): Effect.fn.Return<
  AcpSessionRuntime.AcpSessionRuntime["Service"],
  EffectAcpErrors.AcpError,
  ChildProcessSpawner.ChildProcessSpawner | SecureRandom.SecureRandom | Scope.Scope
> {
  const { fxSettings, environment, ...runtimeOptions } = input;
  const context = yield* Layer.build(
    AcpSessionRuntime.layer({
      ...runtimeOptions,
      spawn: {
        command: fxSettings.binaryPath || "fx",
        args: ["acp"],
        cwd: input.cwd,
        env: { ...environment },
      },
      cancelBehavior: FX_ACP_CANCEL_BEHAVIOR,
    }),
  );
  return yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(Effect.provide(context));
});

/**
 * fx's live request status, `_meta.fx.modelResponseRecovery` on `session_info_update`
 * (vercel-labs/fx `src/acp/types.zig`). fx retries rate limits itself; on an account out of
 * credits or past its daily limit it reports `state: "need_user"` with `need: "quota"` or
 * `"daily_limit"` and waits for its user instead of ending the turn.
 */
const FxModelResponseRecovery = Schema.Struct({
  state: Schema.String,
  need: Schema.optional(Schema.String),
  message: Schema.optional(Schema.String),
});
const FxRecoveryMeta = Schema.Struct({
  fx: Schema.Struct({ modelResponseRecovery: Schema.NullOr(FxModelResponseRecovery) }),
});
const decodeFxRecoveryMeta = Schema.decodeUnknownOption(FxRecoveryMeta);
const FX_ACCOUNT_LIMIT_NEEDS = new Set(["quota", "daily_limit"]);

// fx prints a daily limit's reset as "resets in under a minute", "N min", "N h" or "N h N min",
// flooring to whole minutes and never in days (`recovery.zig` dailyLimitStatus); the margin covers
// the floored part and lands recovery after the reset, as Pi's does.
const FX_DAILY_RESET = /resets in (?:(under a minute)|(\d+) h(?: (\d+) min)?|(\d+) min)\b/;
const FX_DAILY_RESET_MARGIN_MS = 90_000;

function fxDailyResetAt(message: string, receivedAt: DateTime.Utc): string | null {
  const reset = FX_DAILY_RESET.exec(message);
  if (reset === null) return null;
  const printedMinutes =
    reset[1] !== undefined ? 0 : Number(reset[2] ?? 0) * 60 + Number(reset[3] ?? reset[4] ?? 0);
  return DateTime.formatIso(
    DateTime.add(receivedAt, {
      milliseconds: printedMinutes * 60_000 + FX_DAILY_RESET_MARGIN_MS,
    }),
  );
}

/** The usage limit an fx turn waits on, which only its user can lift. */
export function fxParkedTurnFailure(
  notification: EffectAcpSchema.SessionNotification,
  receivedAt: DateTime.Utc,
) {
  const update = notification.update;
  if (update.sessionUpdate !== "session_info_update") return undefined;
  const recovery = Option.getOrUndefined(decodeFxRecoveryMeta(update._meta))?.fx
    .modelResponseRecovery;
  if (
    recovery == null ||
    recovery.state !== "need_user" ||
    recovery.need === undefined ||
    !FX_ACCOUNT_LIMIT_NEEDS.has(recovery.need)
  ) {
    return undefined;
  }
  const message = recovery.message?.trim() || "Out of credits";
  return makeProviderFailure({
    class: "usage_limit",
    code: recovery.need,
    message: `fx: ${message}`,
    resetAt: recovery.need === "daily_limit" ? fxDailyResetAt(message, receivedAt) : null,
  });
}

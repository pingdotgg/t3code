import type * as EffectAcpSchema from "effect-acp/compat";
import type { ModelSelection } from "@t3tools/contracts";
import type { FxSettings } from "../settings.ts";
import { getModelSelectionStringOptionValue } from "@t3tools/shared/model";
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
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

import {
  FX_DEFAULT_EFFORT,
  FX_DEFAULT_MODEL_SLUG,
  FX_DRIVER_KIND,
  FX_EFFORT_CONFIG_ID,
  FX_FULL_ACCESS_MODE_ID,
  FX_MODE_CONFIG_ID,
  FX_SUPPORTED_RUNTIME_MODES,
  type FxModelChoice,
} from "./constants.ts";

export {
  FX_DRIVER_KIND,
  FX_FULL_ACCESS_MODE_ID,
  FX_MODE_CONFIG_ID,
  FX_SUPPORTED_RUNTIME_MODES,
  type FxModelChoice,
};

const FX_PROVIDER_CONFIG_ID = "provider";
const FX_MODEL_CONFIG_ID = "model";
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
  policy: ProviderAdapter.ProviderAdapterRuntimePolicy,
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
/**
 * Where a Full access policy runs Supervised because the installed fx has no
 * such mode. A subagent's prompt carries its own session id, so one from a
 * session never configured here follows the session configured last.
 */
export interface FxSupervisedFallback {
  readonly sessions: Set<string>;
  latest: boolean;
}
export const makeFxSupervisedFallback = (): FxSupervisedFallback => ({
  sessions: new Set(),
  latest: false,
});

export function fxPermissionDisposition(
  policy: ProviderAdapter.ProviderAdapterRuntimePolicy,
  request: EffectAcpSchema.RequestPermissionRequest,
  fallback?: FxSupervisedFallback,
): AcpPermissionDisposition {
  const mode = fxSessionModeForPolicy(policy);
  if (mode === "auto") return "ask";
  const supervised =
    fallback !== undefined && (fallback.latest || fallback.sessions.has(request.sessionId));
  return mode === FX_FULL_ACCESS_MODE_ID && !supervised
    ? acpPermissionDisposition(policy, request)
    : acpPermissionDisposition({ ...policy, runtimeMode: "approval-required" }, request);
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
 * fx 0.0.13 reports `ask` but enforces its saved default until a client writes the mode, so the
 * first write after start or load always goes out. An unadvertised mode fails before anything is
 * sent, except Full access, which a thread can ask for before `fx status` says this fx has it:
 * that session runs `ask` and `fallback` keeps T3 from answering its prompts itself.
 */
export function withFxSessionMode(
  runtime: AcpSessionRuntime.AcpSessionRuntime["Service"],
  fallback = makeFxSupervisedFallback(),
): AcpSessionRuntime.AcpSessionRuntime["Service"] {
  let sessionId: string | undefined;
  let pendingSessionId: string | undefined;
  const activated = <E, R>(
    effect: Effect.Effect<AcpSessionRuntime.AcpSessionRuntimeStartResult, E, R>,
  ) =>
    effect.pipe(
      Effect.tap((result) =>
        Effect.sync(() => {
          sessionId = result.sessionId;
          pendingSessionId = result.sessionId;
        }),
      ),
    );
  return {
    ...runtime,
    start: () => activated(runtime.start()),
    newSession: (options) => activated(runtime.newSession(options)),
    loadSession: (sessionId, options) => activated(runtime.loadSession(sessionId, options)),
    resumeSession: (sessionId, options) => activated(runtime.resumeSession(sessionId, options)),
    forkSession: (sessionId, options) => activated(runtime.forkSession(sessionId, options)),
    setMode: Effect.fn("setFxMode")(function* (requested) {
      const state = yield* runtime.getModeState;
      const advertised = state?.availableModes.map((mode) => mode.id) ?? [];
      const supervised =
        requested === FX_FULL_ACCESS_MODE_ID &&
        !advertised.includes(FX_FULL_ACCESS_MODE_ID) &&
        advertised.includes("ask");
      fallback.latest = supervised;
      if (sessionId !== undefined) {
        if (supervised) fallback.sessions.add(sessionId);
        else fallback.sessions.delete(sessionId);
      }
      const target = fxModeId(supervised ? "ask" : requested, advertised);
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
      if (pendingSessionId === undefined || state?.currentModeId !== target) {
        const response = yield* runtime.setMode(target);
        pendingSessionId = undefined;
        return response;
      }
      yield* runtime.request("session/set_config_option", {
        sessionId: pendingSessionId,
        configId: FX_MODE_CONFIG_ID,
        value: target,
      });
      // Only a write fx took counts, so a retried setup sends it again.
      pendingSessionId = undefined;
      return {};
    }),
  };
}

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

/** The shared option loop writes a stored effort; a thread without one starts at medium, or auto if medium is not advertised. */
export const applyFxEffortDefault = Effect.fn("applyFxEffortDefault")(function* (
  runtime: Pick<
    AcpSessionRuntime.AcpSessionRuntime["Service"],
    "getConfigOptions" | "setConfigOption"
  >,
  modelSelection: ModelSelection,
): Effect.fn.Return<void, EffectAcpErrors.AcpError> {
  if (getModelSelectionStringOptionValue(modelSelection, FX_EFFORT_CONFIG_ID)) return;
  const option = (yield* runtime.getConfigOptions).find(
    (entry) => entry.id === FX_EFFORT_CONFIG_ID && entry.type === "select",
  );
  if (option === undefined) return;
  const values = collectSessionConfigOptionValues(option);
  const target = values.includes(FX_DEFAULT_EFFORT)
    ? FX_DEFAULT_EFFORT
    : values.includes("auto")
      ? "auto"
      : undefined;
  if (target !== undefined) {
    yield* runtime.setConfigOption(FX_EFFORT_CONFIG_ID, target);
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
  ChildProcessSpawner.ChildProcessSpawner | Scope.Scope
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

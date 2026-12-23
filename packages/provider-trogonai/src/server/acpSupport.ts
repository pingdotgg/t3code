import type * as EffectAcpSchema from "effect-acp/compat";
import { type ModelSelection } from "@t3tools/contracts/modelSelection";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import { type RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { TrogonAiSettings } from "../settings.ts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as EffectAcpErrors from "effect-acp/errors";

import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  acpPermissionDisposition,
  type AcpPermissionDisposition,
} from "@t3tools/provider-acp/server/clientPolicy";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";

export const TROGONAI_DRIVER_KIND = ProviderDriverKind.make("trogonai");
/** T3's slug for "Default": the session keeps the model the harness starts on. */
export const TROGONAI_DEFAULT_MODEL_SLUG = "default";
/** The harness's reasoning effort session option, offered while the model takes one. */
export const TROGONAI_EFFORT_CONFIG_ID = "effort";
/** The harness's effort value that leaves the choice to the model. */
export const TROGONAI_DEFAULT_EFFORT = "auto";

/**
 * The harness's `mode` choices, `ask`, `auto` (an automatic safety review) and
 * `full-access`, which T3's Supervised, Auto and Full access select.
 */
export const TROGONAI_SUPPORTED_RUNTIME_MODES = [
  "approval-required",
  "auto",
  "full-access",
] as const satisfies ReadonlyArray<RuntimeMode>;

/**
 * An explicit approval or sandbox policy runs `ask`, so it never launches a
 * mode that performs writes the policy meant to confine.
 */
export function trogonAiSessionModeForPolicy(
  policy: ProviderAdapter.ProviderAdapterRuntimePolicy,
): "ask" | "auto" | "full-access" {
  if (policy.approvalPolicy !== undefined || policy.sandboxPolicy !== undefined) return "ask";
  switch (policy.runtimeMode) {
    case "auto":
      return "auto";
    case "full-access":
      return "full-access";
    default:
      return "ask";
  }
}

/**
 * In `auto` the harness asks only about what its own review refused, so every
 * such prompt reaches the user. The other modes answer by the shared ACP policy.
 */
export function trogonAiPermissionDisposition(
  policy: ProviderAdapter.ProviderAdapterRuntimePolicy,
  request: EffectAcpSchema.RequestPermissionRequest,
): AcpPermissionDisposition {
  switch (trogonAiSessionModeForPolicy(policy)) {
    case "auto":
      return "ask";
    case "full-access":
      return acpPermissionDisposition(policy, request);
    case "ask":
      return acpPermissionDisposition({ ...policy, runtimeMode: "approval-required" }, request);
  }
}

const TROGONAI_MODEL_CONFIG_ID = "model";

/**
 * Writes to the `model` option by id: the harness's `provider` option also has
 * the `model` category and comes first, so a lookup by category would pick it.
 * "Default" keeps the session's model; an unlisted (custom) id still goes out.
 */
export const applyTrogonAiModelSelection = Effect.fn("applyTrogonAiModelSelection")(function* (
  runtime: Pick<
    AcpSessionRuntime.AcpSessionRuntime["Service"],
    "getConfigOptions" | "setConfigOption"
  >,
  modelSelection: ModelSelection,
): Effect.fn.Return<string | undefined, EffectAcpErrors.AcpError> {
  const option = (yield* runtime.getConfigOptions).find(
    (entry) => entry.id === TROGONAI_MODEL_CONFIG_ID,
  );
  const current = option?.type === "select" ? option.currentValue : undefined;
  const requested = modelSelection.model.trim();
  if (requested.length === 0 || requested === TROGONAI_DEFAULT_MODEL_SLUG) return current;
  if (requested === current) return current;
  yield* runtime.setConfigOption(TROGONAI_MODEL_CONFIG_ID, requested, {
    allowUnlistedValue: true,
  });
  return requested;
});

/** `--model` makes "Default" run the instance's chosen model. */
export function trogonAiAcpArgs(settings: Pick<TrogonAiSettings, "model">): ReadonlyArray<string> {
  return settings.model.length > 0 ? ["acp", "--model", settings.model] : ["acp"];
}

interface TrogonAiAcpRuntimeInput extends Omit<
  AcpSessionRuntime.AcpSessionRuntimeOptions,
  "authMethodId" | "spawn"
> {
  readonly settings: Pick<TrogonAiSettings, "binaryPath" | "model">;
  readonly environment?: NodeJS.ProcessEnv;
}

export const makeTrogonAiAcpRuntime = Effect.fn("makeTrogonAiAcpRuntime")(function* (
  input: TrogonAiAcpRuntimeInput,
): Effect.fn.Return<
  AcpSessionRuntime.AcpSessionRuntime["Service"],
  EffectAcpErrors.AcpError,
  ChildProcessSpawner.ChildProcessSpawner | Scope.Scope
> {
  const { settings, environment, ...runtimeOptions } = input;
  const context = yield* Layer.build(
    AcpSessionRuntime.layer({
      ...runtimeOptions,
      spawn: {
        command: settings.binaryPath || "trogonai-agent",
        args: [...trogonAiAcpArgs(settings)],
        cwd: input.cwd,
        ...(environment === undefined ? {} : { env: environment }),
      },
    }),
  );
  return yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(Effect.provide(context));
});

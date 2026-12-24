import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  acpPermissionDisposition,
  type AcpPermissionDisposition,
} from "@t3tools/provider-acp/server/clientPolicy";
import {
  collectSessionConfigOptionValues,
  type AcpToolCallState,
} from "@t3tools/provider-acp/server/runtimeModel";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type * as EffectAcpSchema from "effect-acp/compat";
import * as EffectAcpErrors from "effect-acp/errors";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import type * as Scope from "effect/Scope";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import type { EmpryoSettings } from "../settings.ts";
import { EMPRYO_DEFAULT_MODEL_SLUG } from "./constants.ts";

const EMPRYO_MODEL_CONFIG_ID = "model";
export const EMPRYO_APPROVALS_CONFIG_ID = "approvals";

const hasPolicyOverride = (policy: ProviderAdapter.ProviderAdapterRuntimePolicy) =>
  policy.approvalPolicy !== undefined || policy.sandboxPolicy !== undefined;

export function empryoApprovalsForPolicy(
  policy: ProviderAdapter.ProviderAdapterRuntimePolicy,
): "ask" | "review" | "full" {
  if (hasPolicyOverride(policy)) return "ask";
  switch (policy.runtimeMode) {
    case "auto":
      return "review";
    case "full-access":
      return "full";
    default:
      return "ask";
  }
}

export function empryoPermissionDisposition(
  policy: ProviderAdapter.ProviderAdapterRuntimePolicy,
  request: EffectAcpSchema.RequestPermissionRequest,
): AcpPermissionDisposition {
  return hasPolicyOverride(policy) ? acpPermissionDisposition(policy, request) : "ask";
}

const decodeRefusedToolOutput = Schema.decodeUnknownOption(
  Schema.Struct({ success: Schema.Literal(false) }),
);

export function normalizeEmpryoToolCall(tool: AcpToolCallState): AcpToolCallState {
  return tool.status === "completed" && Option.isSome(decodeRefusedToolOutput(tool.data.rawOutput))
    ? { ...tool, status: "failed" }
    : tool;
}

type EmpryoConfigRuntime = Pick<
  AcpSessionRuntime.AcpSessionRuntime["Service"],
  "getConfigOptions" | "setConfigOption"
>;

export const requireEmpryoApprovals = Effect.fn("requireEmpryoApprovals")(function* (
  runtime: Pick<EmpryoConfigRuntime, "getConfigOptions">,
): Effect.fn.Return<void, EffectAcpErrors.AcpError> {
  const options = yield* runtime.getConfigOptions;
  const approvals = options.find((option) => option.id === EMPRYO_APPROVALS_CONFIG_ID);
  const offered = approvals === undefined ? [] : collectSessionConfigOptionValues(approvals);
  if (["ask", "review", "full"].every((value) => offered.includes(value))) return;
  return yield* new EffectAcpErrors.AcpRequestError({
    code: -32603,
    errorMessage: "This Empryo version cannot apply T3 Code's permission modes. Update Empryo.",
  });
});

export const applyEmpryoModelSelection = Effect.fn("applyEmpryoModelSelection")(function* (
  runtime: EmpryoConfigRuntime,
  modelSelection: ModelSelection,
  defaultModel: Effect.Effect<string | undefined>,
): Effect.fn.Return<string | undefined, EffectAcpErrors.AcpError> {
  const option = (yield* runtime.getConfigOptions).find(
    (entry) => entry.id === EMPRYO_MODEL_CONFIG_ID,
  );
  const current = option?.type === "select" ? option.currentValue : undefined;
  const requested = modelSelection.model.trim();
  const target =
    requested.length === 0 || requested === EMPRYO_DEFAULT_MODEL_SLUG
      ? yield* defaultModel
      : requested;
  if (target === undefined || target === current) return current;
  yield* runtime.setConfigOption(EMPRYO_MODEL_CONFIG_ID, target);
  return target;
});

interface EmpryoAcpRuntimeInput extends Omit<
  AcpSessionRuntime.AcpSessionRuntimeOptions,
  "authMethodId" | "spawn"
> {
  readonly settings: Pick<EmpryoSettings, "binaryPath">;
  readonly environment: NodeJS.ProcessEnv;
}

export const makeEmpryoAcpRuntime = Effect.fn("makeEmpryoAcpRuntime")(function* (
  input: EmpryoAcpRuntimeInput,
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
        command: settings.binaryPath || "empryo",
        args: ["acp"],
        cwd: input.cwd,
        env: environment,
      },
    }),
  );
  return yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(Effect.provide(context));
});

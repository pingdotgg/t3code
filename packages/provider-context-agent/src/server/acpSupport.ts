/**
 * context-agent's ACP support: the engine's `context-agent acp` bridge runs on
 * stdio through the shared ACP runtime. The engine advertises no session modes
 * and no model config options, so none are mapped here.
 *
 * @module provider-context-agent/server/acpSupport
 */
import {
  type ProviderOptionDescriptor,
  ProviderDriverKind,
  type RuntimeMode,
} from "@t3tools/contracts";
import type { ContextAgentSettings } from "../settings.ts";
import type * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import type * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as EffectAcpErrors from "effect-acp/errors";

import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";

export const CONTEXT_AGENT_DRIVER_KIND = ProviderDriverKind.make("contextAgent");
/** T3's slug for the model the context-agent app itself has selected. */
export const CONTEXT_AGENT_DEFAULT_MODEL_SLUG = "default";
export const CONTEXT_AGENT_EFFORT_CONFIG_ID = "effort";
const CONTEXT_AGENT_EFFORT_LABELS: Readonly<Record<string, string>> = {
  default: "Default",
  auto: "Auto",
  none: "None",
  minimal: "Minimal",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
};

/** The effort choices of one model: the efforts the app lists for it, its own default marked. */
export const contextAgentEffortDescriptor = (
  efforts: ReadonlyArray<string>,
  defaultEffort: string | undefined,
): ProviderOptionDescriptor => ({
  id: CONTEXT_AGENT_EFFORT_CONFIG_ID,
  label: "Effort",
  type: "select",
  options: efforts.map((id) => ({
    id,
    label: CONTEXT_AGENT_EFFORT_LABELS[id] ?? id,
    ...(id === defaultEffort ? { isDefault: true } : {}),
  })),
});

/** The engine has a permission mode for each of T3's runtime modes. */
export const CONTEXT_AGENT_SUPPORTED_RUNTIME_MODES = [
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
] as const satisfies ReadonlyArray<RuntimeMode>;

/** The engine's permission modes, which the bridge advertises as ACP session modes. */
export type ContextAgentPermissionMode = "supervised" | "ask" | "auto" | "full";

const CONTEXT_AGENT_MODE_FOR_RUNTIME_MODE = {
  "approval-required": "supervised",
  "auto-accept-edits": "ask",
  auto: "auto",
  "full-access": "full",
} as const satisfies Record<RuntimeMode, ContextAgentPermissionMode>;

/**
 * The engine mode a thread's policy runs on. An explicit approval or sandbox policy runs
 * `supervised`, so it never starts a mode that writes what the policy meant to confine.
 */
export function contextAgentModeForPolicy(policy: {
  readonly runtimeMode: RuntimeMode;
  readonly approvalPolicy?: unknown;
  readonly sandboxPolicy?: unknown;
}): ContextAgentPermissionMode {
  return policy.approvalPolicy !== undefined || policy.sandboxPolicy !== undefined
    ? "supervised"
    : CONTEXT_AGENT_MODE_FOR_RUNTIME_MODE[policy.runtimeMode];
}

/** context-agent answers a cancelled prompt only when the next prompt arrives. */
export const CONTEXT_AGENT_ACP_CANCEL_BEHAVIOR = "wait-for-prompt" as const;

interface ContextAgentAcpRuntimeInput extends Omit<
  AcpSessionRuntime.AcpSessionRuntimeOptions,
  "authMethodId" | "spawn" | "cancelBehavior"
> {
  readonly contextAgentSettings: Pick<ContextAgentSettings, "command">;
  readonly environment?: NodeJS.ProcessEnv;
}

export const makeContextAgentAcpRuntime = Effect.fn("makeContextAgentAcpRuntime")(function* (
  input: ContextAgentAcpRuntimeInput,
): Effect.fn.Return<
  AcpSessionRuntime.AcpSessionRuntime["Service"],
  EffectAcpErrors.AcpError,
  ChildProcessSpawner.ChildProcessSpawner | SecureRandom.SecureRandom | Scope.Scope
> {
  const { contextAgentSettings, environment, ...runtimeOptions } = input;
  const context = yield* Layer.build(
    AcpSessionRuntime.layer({
      ...runtimeOptions,
      spawn: {
        command: contextAgentSettings.command || "context-agent",
        args: ["acp"],
        cwd: input.cwd,
        env: { ...environment },
      },
      cancelBehavior: CONTEXT_AGENT_ACP_CANCEL_BEHAVIOR,
    }),
  );
  return yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(Effect.provide(context));
});

import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";

import { EnvironmentId, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const EnvironmentWakeOutcome = Schema.Literals(["noop", "already_running", "woken"]);
export type EnvironmentWakeOutcome = typeof EnvironmentWakeOutcome.Type;

export const EnvironmentWakeErrorReason = Schema.Literals(["wake_failed", "wake_timed_out"]);
export type EnvironmentWakeErrorReason = typeof EnvironmentWakeErrorReason.Type;

export const EnvironmentWakeTarget = Schema.Struct({
  userId: TrimmedNonEmptyString,
  environmentId: TrimmedNonEmptyString,
});
export type EnvironmentWakeTarget = typeof EnvironmentWakeTarget.Type;

export const EnvironmentWakeResult = Schema.Struct({
  outcome: EnvironmentWakeOutcome,
});
export type EnvironmentWakeResult = typeof EnvironmentWakeResult.Type;

export class EnvironmentWakeRpcError extends Schema.TaggedError<EnvironmentWakeRpcError>()(
  "EnvironmentWakeRpcError",
  {
    environmentId: Schema.String,
    reason: EnvironmentWakeErrorReason,
    detail: Schema.optional(Schema.String),
  },
) {
  override get message(): string {
    return this.detail
      ? `Environment '${this.environmentId}' wake failed (${this.reason}): ${this.detail}`
      : `Environment '${this.environmentId}' wake failed: ${this.reason}`;
  }
}

const wakeEnvironmentRpc = Rpc.make("wake", {
  payload: EnvironmentWakeTarget,
  success: EnvironmentWakeResult,
  error: EnvironmentWakeRpcError,
});

const retainIdleTunnelRpc = Rpc.make("retainIdleTunnel", {
  payload: EnvironmentWakeTarget,
  success: Schema.Boolean,
});

/**
 * `linked`: the relay holds an environment link for this account's sandbox environment.
 * Otherwise `email` is a verified address of the account, which the sandbox asks to join.
 */
export const SandboxEnsureRequest = Schema.Union([
  Schema.Struct({ userId: TrimmedNonEmptyString, linked: Schema.Literal(true) }),
  Schema.Struct({
    userId: TrimmedNonEmptyString,
    linked: Schema.Literal(false),
    email: TrimmedNonEmptyString,
  }),
]);
export type SandboxEnsureRequest = typeof SandboxEnsureRequest.Type;

/**
 * `unavailable`: this deployment creates no sandboxes. `needs_approval`: the sandbox asked to be
 * added to the account (`t3 connect --for`) and waits for request `requestId`, whose
 * verification code is `code`, to be approved. `starting`: the sandbox needs no approval and its
 * server is registering with the relay; ask again until `ready`.
 */
export const SandboxEnsureResult = Schema.Union([
  Schema.Struct({ status: Schema.Literal("unavailable") }),
  Schema.Struct({ status: Schema.Literal("ready"), environmentId: EnvironmentId }),
  Schema.Struct({ status: Schema.Literal("starting"), environmentId: EnvironmentId }),
  Schema.Struct({
    status: Schema.Literal("needs_approval"),
    environmentId: EnvironmentId,
    requestId: TrimmedNonEmptyString,
    code: TrimmedNonEmptyString,
  }),
]);
export type SandboxEnsureResult = typeof SandboxEnsureResult.Type;

export const SandboxEnsureErrorReason = Schema.Literals([
  "lookup_failed",
  "create_failed",
  "wake_failed",
  "link_failed",
  "restart_failed",
]);
export type SandboxEnsureErrorReason = typeof SandboxEnsureErrorReason.Type;

export class SandboxEnsureRpcError extends Schema.TaggedError<SandboxEnsureRpcError>()(
  "SandboxEnsureRpcError",
  {
    environmentId: Schema.String,
    reason: SandboxEnsureErrorReason,
    detail: Schema.optional(Schema.String),
  },
) {
  override get message(): string {
    return this.detail
      ? `Sandbox for environment '${this.environmentId}' could not be ensured (${this.reason}): ${this.detail}`
      : `Sandbox for environment '${this.environmentId}' could not be ensured: ${this.reason}`;
  }
}

const ensureSandboxRpc = Rpc.make("ensureSandbox", {
  payload: SandboxEnsureRequest,
  success: SandboxEnsureResult,
  error: SandboxEnsureRpcError,
});

/** Reboots the account's own sandbox, which restarts the server its image starts. */
export const SandboxRestartRequest = Schema.Struct({ userId: TrimmedNonEmptyString });
export type SandboxRestartRequest = typeof SandboxRestartRequest.Type;

const restartSandboxRpc = Rpc.make("restartSandbox", {
  payload: SandboxRestartRequest,
  error: SandboxEnsureRpcError,
});

/**
 * Provider-agnostic Effect RPC contract for Worker-to-Worker wake, idle-tunnel retention and
 * sandbox provisioning calls (consumed over Cloudflare Service Bindings via `Cloudflare.RpcWorker`).
 */
export class EnvironmentWakeRpcs extends RpcGroup.make(
  wakeEnvironmentRpc,
  retainIdleTunnelRpc,
  ensureSandboxRpc,
  restartSandboxRpc,
) {}

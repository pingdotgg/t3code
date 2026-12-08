import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";

import { EnvironmentId, IsoDateTime, PositiveInt, TrimmedNonEmptyString } from "./baseSchemas.ts";

/**
 * Supported sandbox runtime providers. Extended by adding new provider literals
 * while keeping callers capability-driven rather than provider-name-driven.
 */
export const SandboxProviderKind = Schema.Literals(["daytona_v2"]);
export type SandboxProviderKind = typeof SandboxProviderKind.Type;

export const SandboxState = Schema.Literals(["creating", "running", "paused", "stopped", "error"]);
export type SandboxState = typeof SandboxState.Type;

/**
 * Capabilities declared by a sandbox provider. Callers branch on these flags
 * rather than checking provider names.
 */
export const SandboxCapabilities = Schema.Struct({
  supportsPause: Schema.Boolean,
  supportsResume: Schema.Boolean,
  supportsPersistentStorage: Schema.Boolean,
  supportsPrivateNetworking: Schema.Boolean,
});
export type SandboxCapabilities = typeof SandboxCapabilities.Type;

/**
 * Scoped provider reference for a sandbox-backed environment.
 * The app `EnvironmentId` is primary; `externalId` is scoped to
 * `(providerKind, providerInstanceId)` (for example, an org's Daytona project).
 */
export const SandboxProviderRef = Schema.Struct({
  providerKind: SandboxProviderKind,
  providerInstanceId: TrimmedNonEmptyString,
  externalId: TrimmedNonEmptyString,
});
export type SandboxProviderRef = typeof SandboxProviderRef.Type;

export const SandboxStorageMount = Schema.Struct({
  mountPath: TrimmedNonEmptyString,
  readOnly: Schema.optional(Schema.Boolean),
});
export type SandboxStorageMount = typeof SandboxStorageMount.Type;

export const SandboxCreateRequest = Schema.Struct({
  environmentId: EnvironmentId,
  providerKind: SandboxProviderKind,
  providerInstanceId: TrimmedNonEmptyString,
  region: Schema.optional(TrimmedNonEmptyString),
  image: Schema.optional(TrimmedNonEmptyString),
  env: Schema.optional(Schema.Record(TrimmedNonEmptyString, Schema.String)),
  idleTimeoutSeconds: Schema.optional(PositiveInt),
  persistent: Schema.optional(Schema.Boolean),
  storageMounts: Schema.optional(Schema.Array(SandboxStorageMount)),
  labels: Schema.optional(Schema.Record(TrimmedNonEmptyString, Schema.String)),
});
export type SandboxCreateRequest = typeof SandboxCreateRequest.Type;

export const SandboxCreateResponse = Schema.Struct({
  environmentId: EnvironmentId,
  ref: SandboxProviderRef,
  state: SandboxState,
  capabilities: SandboxCapabilities,
  createdAt: IsoDateTime,
  region: Schema.optional(TrimmedNonEmptyString),
});
export type SandboxCreateResponse = typeof SandboxCreateResponse.Type;

export const SandboxStatusRequest = Schema.Struct({
  environmentId: EnvironmentId,
  ref: SandboxProviderRef,
});
export type SandboxStatusRequest = typeof SandboxStatusRequest.Type;

export const SandboxStatusResponse = Schema.Struct({
  environmentId: EnvironmentId,
  ref: SandboxProviderRef,
  state: SandboxState,
  capabilities: SandboxCapabilities,
  updatedAt: IsoDateTime,
  region: Schema.optional(TrimmedNonEmptyString),
});
export type SandboxStatusResponse = typeof SandboxStatusResponse.Type;

export const SandboxWakeRequest = Schema.Struct({
  environmentId: EnvironmentId,
  ref: SandboxProviderRef,
  timeoutMs: Schema.optional(PositiveInt),
});
export type SandboxWakeRequest = typeof SandboxWakeRequest.Type;

export const SandboxWakeOutcome = Schema.Literals(["already_running", "woken"]);
export type SandboxWakeOutcome = typeof SandboxWakeOutcome.Type;

export const SandboxWakeResponse = Schema.Struct({
  environmentId: EnvironmentId,
  ref: SandboxProviderRef,
  state: SandboxState,
  outcome: SandboxWakeOutcome,
  wokeAt: IsoDateTime,
});
export type SandboxWakeResponse = typeof SandboxWakeResponse.Type;

export const SandboxPauseRequest = Schema.Struct({
  environmentId: EnvironmentId,
  ref: SandboxProviderRef,
});
export type SandboxPauseRequest = typeof SandboxPauseRequest.Type;

export const SandboxPauseResponse = Schema.Struct({
  environmentId: EnvironmentId,
  ref: SandboxProviderRef,
  state: SandboxState,
  pausedAt: IsoDateTime,
});
export type SandboxPauseResponse = typeof SandboxPauseResponse.Type;

export const SandboxDestroyRequest = Schema.Struct({
  environmentId: EnvironmentId,
  ref: SandboxProviderRef,
});
export type SandboxDestroyRequest = typeof SandboxDestroyRequest.Type;

export const SandboxDestroyResponse = Schema.Struct({
  environmentId: EnvironmentId,
  ref: SandboxProviderRef,
  destroyed: Schema.Boolean,
});
export type SandboxDestroyResponse = typeof SandboxDestroyResponse.Type;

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

/**
 * Provider-agnostic Effect RPC contract for Worker-to-Worker wake, idle-tunnel retention and
 * sandbox provisioning calls (consumed over Cloudflare Service Bindings via `Cloudflare.RpcWorker`).
 */
export class EnvironmentWakeRpcs extends RpcGroup.make(
  wakeEnvironmentRpc,
  retainIdleTunnelRpc,
  ensureSandboxRpc,
) {}

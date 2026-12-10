import * as Rpc from "effect/rpc/Rpc";
import * as RpcGroup from "effect/rpc/RpcGroup";
import * as Schema from "effect/Schema";

import { EnvironmentId, TrimmedNonEmptyString } from "./baseSchemas.ts";

export const EnvironmentWakeTarget = Schema.Struct({
  userId: TrimmedNonEmptyString,
  environmentId: EnvironmentId,
});
export type EnvironmentWakeTarget = typeof EnvironmentWakeTarget.Type;

const retainIdleTunnelRpc = Rpc.make("retainIdleTunnel", {
  payload: EnvironmentWakeTarget,
  success: Schema.Boolean,
});

/**
 * `linked`: the relay holds an environment link for this account's sandbox environment.
 * Otherwise `linkGrant` is a single-use grant the sandbox's server links the account with.
 */
export const SandboxEnsureRequest = Schema.Union([
  Schema.Struct({
    userId: TrimmedNonEmptyString,
    orgId: Schema.optionalKey(TrimmedNonEmptyString),
    linked: Schema.Literal(true),
  }),
  Schema.Struct({
    userId: TrimmedNonEmptyString,
    orgId: TrimmedNonEmptyString,
    linked: Schema.Literal(false),
    linkGrant: TrimmedNonEmptyString,
  }),
]);
export type SandboxEnsureRequest = typeof SandboxEnsureRequest.Type;

/**
 * `unavailable`: this deployment creates no sandboxes. `starting`: the sandbox runs and its server
 * is registering with the relay; ask again until `ready`.
 */
export const SandboxEnsureResult = Schema.Union([
  Schema.Struct({ status: Schema.Literal("unavailable") }),
  Schema.Struct({ status: Schema.Literal("ready"), environmentId: EnvironmentId }),
  Schema.Struct({ status: Schema.Literal("starting"), environmentId: EnvironmentId }),
]);
export type SandboxEnsureResult = typeof SandboxEnsureResult.Type;

export const SandboxEnsureErrorReason = Schema.Literals([
  "ensure_failed",
  "link_failed",
  "restart_failed",
  "delete_failed",
  "delete_pending",
  "keep_awake_failed",
  "backup_restore_failed",
]);
export type SandboxEnsureErrorReason = typeof SandboxEnsureErrorReason.Type;

export const SandboxBootFailureReason = Schema.Literals([
  "backup_credentials_failed",
  "backup_restore_failed",
  "server_crashed",
]);
export type SandboxBootFailureReason = typeof SandboxBootFailureReason.Type;

/** Fixed path where `t3 sandbox-boot` atomically writes its current `SandboxBootPhase`. */
export const SANDBOX_BOOT_STATUS_PATH = "/tmp/t3-sandbox-boot.json";

/**
 * Typed boot phase written atomically by `t3 sandbox-boot` so the wake Worker can distinguish
 * an active backup restore from a stuck container or a fatal restore error.
 */
export const SandboxBootPhase = Schema.Union([
  Schema.Struct({ phase: Schema.Literal("restoring"), updatedAtMs: Schema.Number }),
  Schema.Struct({ phase: Schema.Literal("starting"), updatedAtMs: Schema.Number }),
  Schema.Struct({ phase: Schema.Literal("serving"), updatedAtMs: Schema.Number }),
  Schema.Struct({
    phase: Schema.Literal("failed"),
    reason: SandboxBootFailureReason,
    detail: Schema.optionalKey(Schema.String),
    updatedAtMs: Schema.Number,
  }),
]);
export type SandboxBootPhase = typeof SandboxBootPhase.Type;

/**
 * AWS container-credentials payload plus R2 bucket/endpoint/prefix returned by `SandboxBackupApi`
 * and consumed by `t3 sandbox-boot` / Litestream.
 */
export const SandboxBackupCredentials = Schema.Struct({
  AccessKeyId: TrimmedNonEmptyString,
  SecretAccessKey: TrimmedNonEmptyString,
  Token: TrimmedNonEmptyString,
  Expiration: TrimmedNonEmptyString,
  Bucket: TrimmedNonEmptyString,
  Endpoint: TrimmedNonEmptyString,
  Prefix: TrimmedNonEmptyString,
});
export type SandboxBackupCredentials = typeof SandboxBackupCredentials.Type;

export class SandboxEnsureRpcError extends Schema.TaggedError<SandboxEnsureRpcError>()(
  "SandboxEnsureRpcError",
  {
    environmentId: Schema.String,
    reason: SandboxEnsureErrorReason,
  },
) {
  override get message(): string {
    return `Sandbox request for environment '${this.environmentId}' failed: ${this.reason}`;
  }
}

const ensureSandboxRpc = Rpc.make("ensureSandbox", {
  payload: SandboxEnsureRequest,
  success: SandboxEnsureResult,
  error: SandboxEnsureRpcError,
});

/** Identifies the account whose own sandbox the call targets. */
export const SandboxAccountRequest = Schema.Struct({ userId: TrimmedNonEmptyString });
export type SandboxAccountRequest = typeof SandboxAccountRequest.Type;

/** Reboots the account's own sandbox, which restarts the server its image starts. */
export const SandboxRestartRequest = SandboxAccountRequest;
export type SandboxRestartRequest = SandboxAccountRequest;

const restartSandboxRpc = Rpc.make("restartSandbox", {
  payload: SandboxRestartRequest,
  error: SandboxEnsureRpcError,
});

/** Deletes the account's own sandbox, if it has one. */
export const SandboxDeleteRequest = SandboxAccountRequest;
export type SandboxDeleteRequest = SandboxAccountRequest;

const deleteSandboxRpc = Rpc.make("deleteSandbox", {
  payload: SandboxDeleteRequest,
  error: SandboxEnsureRpcError,
});

/** Holds off the idle pause of the account's own sandbox while its agents work. */
export const SandboxKeepAwakeRequest = SandboxAccountRequest;
export type SandboxKeepAwakeRequest = SandboxAccountRequest;

const keepSandboxAwakeRpc = Rpc.make("keepSandboxAwake", {
  payload: SandboxKeepAwakeRequest,
  error: SandboxEnsureRpcError,
});

/** Reads the sandbox's typed boot phase over Daytona exec without waking or creating it. */
const probeBootPhaseRpc = Rpc.make("probeBootPhase", {
  payload: SandboxAccountRequest,
  success: Schema.NullOr(SandboxBootPhase),
  error: SandboxEnsureRpcError,
});

/**
 * Provider-agnostic Effect RPC contract for Worker-to-Worker sandbox provisioning, wake, restart,
 * deletion, keep-awake, boot-phase probe and idle-tunnel retention calls, made over a Cloudflare service binding.
 */
export class EnvironmentWakeRpcs extends RpcGroup.make(
  retainIdleTunnelRpc,
  ensureSandboxRpc,
  restartSandboxRpc,
  deleteSandboxRpc,
  keepSandboxAwakeRpc,
  probeBootPhaseRpc,
) {}

import type { EnvironmentId } from "@t3tools/contracts";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";

export const SandboxProviderKind = Schema.Literal("daytona_v2");
export type SandboxProviderKind = typeof SandboxProviderKind.Type;

export type SandboxState = "creating" | "running" | "paused" | "stopped" | "error";

/** A sandbox in a provider project: `externalId` is scoped to `providerInstanceId`. */
export interface SandboxProviderRef {
  readonly providerKind: SandboxProviderKind;
  readonly providerInstanceId: string;
  readonly externalId: string;
}

export interface SandboxCreateRequest {
  readonly environmentId: EnvironmentId;
  readonly providerKind: SandboxProviderKind;
  readonly providerInstanceId: string;
  readonly region?: string;
  readonly image?: string;
  readonly env?: Readonly<Record<string, string>>;
  readonly idleTimeoutSeconds?: number;
  readonly persistent?: boolean;
  readonly labels?: Readonly<Record<string, string>>;
}

export interface SandboxCreateResponse {
  readonly environmentId: EnvironmentId;
  readonly ref: SandboxProviderRef;
  readonly state: SandboxState;
  readonly createdAt: string;
  readonly region?: string;
}

export interface SandboxWakeRequest {
  readonly environmentId: EnvironmentId;
  readonly ref: SandboxProviderRef;
  readonly timeoutMs?: number;
}

export interface SandboxWakeResponse {
  readonly environmentId: EnvironmentId;
  readonly ref: SandboxProviderRef;
  readonly state: SandboxState;
  readonly outcome: "already_running" | "woken";
  readonly wokeAt: string;
}

export const SandboxWakeErrorReason = Schema.Literals([
  "timeout",
  "provider_failure",
  "invalid_state",
]);
export type SandboxWakeErrorReason = typeof SandboxWakeErrorReason.Type;

export const SandboxProvisionOperation = Schema.Literals(["create"]);
export type SandboxProvisionOperation = typeof SandboxProvisionOperation.Type;

export const SandboxProvisionErrorReason = Schema.Literals(["provider_failure"]);
export type SandboxProvisionErrorReason = typeof SandboxProvisionErrorReason.Type;

export class SandboxNotFoundError extends Schema.TaggedError<SandboxNotFoundError>()(
  "SandboxNotFoundError",
  {
    environmentId: Schema.String,
    providerKind: SandboxProviderKind,
    externalId: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    return `Sandbox '${this.externalId}' (${this.providerKind}) for environment '${this.environmentId}' was not found`;
  }
}

export class SandboxWakeError extends Schema.TaggedError<SandboxWakeError>()("SandboxWakeError", {
  environmentId: Schema.String,
  providerKind: SandboxProviderKind,
  externalId: Schema.String,
  reason: SandboxWakeErrorReason,
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return `Sandbox '${this.externalId}' (${this.providerKind}) for environment '${this.environmentId}' failed to wake: ${this.reason}`;
  }
}

export class SandboxProvisionError extends Schema.TaggedError<SandboxProvisionError>()(
  "SandboxProvisionError",
  {
    environmentId: Schema.String,
    providerKind: SandboxProviderKind,
    operation: SandboxProvisionOperation,
    reason: SandboxProvisionErrorReason,
    externalId: Schema.optionalKey(Schema.String),
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message(): string {
    const target = this.externalId ? ` '${this.externalId}'` : "";
    return `Sandbox${target} (${this.providerKind}) ${this.operation} failed for environment '${this.environmentId}': ${this.reason}`;
  }
}

export const isSandboxNotFoundError = Schema.is(SandboxNotFoundError);
export const isSandboxWakeError = Schema.is(SandboxWakeError);

export class SandboxProvider extends Context.Service<
  SandboxProvider,
  {
    readonly create: (
      request: SandboxCreateRequest,
    ) => Effect.Effect<SandboxCreateResponse, SandboxProvisionError>;
    readonly wake: (
      request: SandboxWakeRequest,
    ) => Effect.Effect<SandboxWakeResponse, SandboxNotFoundError | SandboxWakeError>;
    /** Reboots a sandbox, which restarts the server its image starts. */
    readonly restart: (
      request: SandboxWakeRequest,
    ) => Effect.Effect<void, SandboxNotFoundError | SandboxWakeError>;
  }
>()("@t3tools/sandbox-core/SandboxProvider") {}

import {
  type AuthClientPresentationMetadata,
  type AuthSessionState,
  type DesktopSshEnvironmentBootstrap,
  type DesktopSshEnvironmentTarget,
  EnvironmentId,
} from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import type * as Scope from "effect/Scope";
import type * as Socket from "effect/socket/Socket";

import { encryptedConnectionRequiredError } from "../connection/errors.ts";
import type { ConnectionAttemptError } from "../connection/model.ts";

export interface PreparedSshEnvironment {
  readonly bootstrap: DesktopSshEnvironmentBootstrap;
  readonly bearerToken: string;
}

export interface ProvisionedSshEnvironment extends PreparedSshEnvironment {
  /** Settles the tunnel opened for this add after the save succeeds or fails. */
  readonly finishTunnelClaim?: (retain: boolean) => Effect.Effect<void>;
  readonly environmentId: EnvironmentId;
  readonly label: string;
}

/** Stable for one signed-in session, including same-account token refreshes. */
export interface CloudSessionIdentity {
  readonly accountId: string;
}

export class CloudSession extends Context.Service<
  CloudSession,
  {
    readonly identity: Effect.Effect<Option.Option<CloudSessionIdentity>>;
    readonly clerkToken: Effect.Effect<string, ConnectionAttemptError>;
  }
>()("@t3tools/client-runtime/platform/capabilities/CloudSession") {}

export class RelayDeviceIdentity extends Context.Service<
  RelayDeviceIdentity,
  {
    readonly deviceId: Effect.Effect<Option.Option<string>, ConnectionAttemptError>;
  }
>()("@t3tools/client-runtime/platform/capabilities/RelayDeviceIdentity") {}

/**
 * A random id this client keeps across launches. Environments it connects to
 * record its hash, so two environments opened from one device share an owner
 * in analytics even when nobody is signed in.
 */
export class AnalyticsDevice extends Context.Reference<{
  readonly id: Effect.Effect<Option.Option<string>>;
}>("@t3tools/client-runtime/platform/capabilities/AnalyticsDevice", {
  defaultValue: () => ({ id: Effect.succeedNone }),
}) {}

/**
 * The client's timeline draws history gaps. A thread whose newest turn is too long to load
 * then opens with that turn's prompt, a gap, and its latest rows.
 */
export class TimelineHistoryGaps extends Context.Reference<boolean>(
  "@t3tools/client-runtime/platform/capabilities/TimelineHistoryGaps",
  { defaultValue: () => false },
) {}
export class ClientPresentation extends Context.Service<
  ClientPresentation,
  {
    readonly metadata: AuthClientPresentationMetadata;
  }
>()("@t3tools/client-runtime/platform/capabilities/ClientPresentation") {}

export class PrimaryEnvironmentAuth extends Context.Service<
  PrimaryEnvironmentAuth,
  {
    readonly bearerToken: Effect.Effect<Option.Option<string>, ConnectionAttemptError>;
  }
>()("@t3tools/client-runtime/platform/capabilities/PrimaryEnvironmentAuth") {}

export class SshEnvironmentGateway extends Context.Service<
  SshEnvironmentGateway,
  {
    /**
     * With `expectedEnvironmentId`, a server that is a different machine fails
     * before its one-time pairing credential is spent.
     */
    readonly provision: (
      target: DesktopSshEnvironmentTarget,
      expectedEnvironmentId?: EnvironmentId,
      password?: import("effect/Redacted").Redacted<string>,
    ) => Effect.Effect<ProvisionedSshEnvironment, ConnectionAttemptError>;
    /**
     * Starts or reuses the remote server for a saved connection. Returns
     * `bearerToken`, the token this client saved from an earlier pairing, while
     * the host still accepts it with the standard scopes, and pairs again only
     * when it does not, so a reconnect adds no session on the host.
     */
    readonly prepare: (input: {
      readonly connectionId: string;
      readonly expectedEnvironmentId: EnvironmentId;
      readonly target: DesktopSshEnvironmentTarget;
      readonly bearerToken?: string;
      /** Set for an explicit user retry, so a stale unreachable breaker is skipped. */
      readonly bypassUnreachableBackoff?: boolean;
    }) => Effect.Effect<PreparedSshEnvironment, ConnectionAttemptError>;
    readonly disconnect: (
      target: DesktopSshEnvironmentTarget,
    ) => Effect.Effect<void, ConnectionAttemptError>;
  }
>()("@t3tools/client-runtime/platform/capabilities/SshEnvironmentGateway") {}

export interface ApprovedNoiseConnection {
  readonly socket: Socket.Socket;
  readonly authSessionState: AuthSessionState;
}

/** A direct address to open Noise against instead of the relay tunnel. */
export interface NoiseEndpointOverride {
  readonly httpBaseUrl: string;
  readonly wsBaseUrl: string;
}

export type NoiseDirectEndpointProbe = "ready" | "refused" | "unprepared" | "compatibility";

export class NoiseConnections extends Context.Service<
  NoiseConnections,
  {
    readonly assertLegacyRelayUpdateAllowed?: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<void, ConnectionAttemptError>;
    readonly readRelayPin?: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<Uint8Array | null, ConnectionAttemptError>;
    readonly openRelay?: (
      environmentId: EnvironmentId,
      endpoint?: NoiseEndpointOverride,
    ) => Effect.Effect<
      { readonly key: Uint8Array; readonly connection: ApprovedNoiseConnection } | null,
      ConnectionAttemptError,
      Scope.Scope
    >;
    /** Checks a direct address without spending a relay credential. */
    readonly probeDirectEndpoint?: (
      environmentId: EnvironmentId,
      httpBaseUrl: string,
    ) => Effect.Effect<NoiseDirectEndpointProbe>;
    readonly openBrowserMedia?: (
      environmentId: EnvironmentId,
      key: Uint8Array,
      endpoint?: NoiseEndpointOverride,
    ) => Effect.Effect<import("../device/hubAccess.ts").DeviceMediaTransport, never, Scope.Scope>;
    readonly openMediaOrigins?: (
      environmentId: EnvironmentId,
      key: Uint8Array,
      endpoint?: NoiseEndpointOverride,
    ) => Effect.Effect<
      import("../connection/model.ts").NoiseMediaOrigins | undefined,
      never,
      Scope.Scope
    >;
    readonly readPin: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<Uint8Array | null, ConnectionAttemptError>;
    readonly open: (
      environmentId: EnvironmentId,
      key: Uint8Array,
      mode?: "rpc" | "media",
      endpoint?: NoiseEndpointOverride,
    ) => Effect.Effect<ApprovedNoiseConnection, ConnectionAttemptError, Scope.Scope>;
  }
>()("@t3tools/client-runtime/platform/capabilities/NoiseConnections") {}

export const assertOrdinaryConnectionAllowed = Effect.fn(
  "NoiseConnections.assertOrdinaryConnectionAllowed",
)(function* (environmentId: EnvironmentId) {
  const noise = yield* Effect.serviceOption(NoiseConnections);
  if (Option.isSome(noise) && (yield* noise.value.readPin(environmentId)) !== null) {
    return yield* encryptedConnectionRequiredError();
  }
});

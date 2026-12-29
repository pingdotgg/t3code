import type { AuthClientPresentationMetadata } from "@t3tools/contracts/auth";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  DesktopSshEnvironmentBootstrap,
  DesktopSshEnvironmentTarget,
} from "@t3tools/contracts/ipc";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import type * as Option from "effect/Option";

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

/** One sign-in to the account on this device. */
export interface AccountSignIn {
  readonly id: string;
  /**
   * A token that proves to a host that this sign-in is live, and nothing more: the relay refuses it.
   * Hosts must never see `CloudSession.clerkToken`, which acts for the account.
   */
  readonly proveLive: Effect.Effect<Option.Option<string>>;
}

export class CloudSession extends Context.Service<
  CloudSession,
  {
    readonly identity: Effect.Effect<Option.Option<CloudSessionIdentity>>;
    readonly clerkToken: Effect.Effect<string, ConnectionAttemptError>;
    /** Without it, hosts can't renew this device's access while the relay is out. */
    readonly signIn?: Effect.Effect<Option.Option<AccountSignIn>>;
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
  /** A client with its own telemetry level supplies it. Without it, the host's level decides. */
  readonly enabled?: () => boolean;
  readonly id: Effect.Effect<Option.Option<string>>;
  /** Names of the Labs toggles that are on in this client. Empty unless the client is at Full. */
  readonly labs?: () => ReadonlyArray<string>;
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

/**
 * Opens a local port that reaches an `iroh://` address, and returns its loopback URLs. Repeated
 * calls for one address reuse the port. `null` where the client cannot run iroh, such as a browser.
 */
export class IrohGateway extends Context.Reference<{
  readonly resolve: (
    irohUrl: string,
  ) => Effect.Effect<
    { readonly httpBaseUrl: string; readonly wsBaseUrl: string },
    ConnectionAttemptError
  >;
} | null>("@t3tools/client-runtime/platform/capabilities/IrohGateway", {
  defaultValue: () => null,
}) {}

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
    }) => Effect.Effect<PreparedSshEnvironment, ConnectionAttemptError>;
    readonly disconnect: (
      target: DesktopSshEnvironmentTarget,
    ) => Effect.Effect<void, ConnectionAttemptError>;
  }
>()("@t3tools/client-runtime/platform/capabilities/SshEnvironmentGateway") {}

import type { AuthAccessTokenResult, AuthClientMetadata } from "@t3tools/contracts/auth";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";

import * as EnvironmentAuth from "./EnvironmentAuth.ts";

export interface ConnectRenewalRequest {
  /** The device's last T3 Connect session token, even an expired one. */
  readonly accessToken: string;
  /** Proves the device's account sign-in is live. */
  readonly accountToken: string;
  readonly proofKeyThumbprint: string;
  readonly consumeProof: Effect.Effect<
    void,
    EnvironmentAuth.ServerAuthInvalidCredentialError | EnvironmentAuth.ServerAuthInternalError
  >;
  readonly requestMetadata: AuthClientMetadata;
  readonly includeRpcWebSocketTicket?: boolean;
}

/**
 * Lets a device T3 Connect approved in again while T3 Connect is out. Refuses everyone unless
 * `cloud/ConnectRenewal.ts` is provided.
 */
export class ConnectRenewal extends Context.Reference<{
  readonly renew: (
    request: ConnectRenewalRequest,
  ) => Effect.Effect<
    AuthAccessTokenResult,
    | EnvironmentAuth.ServerAuthInvalidCredentialError
    | EnvironmentAuth.ServerAuthInvalidRequestError
    | EnvironmentAuth.ServerAuthConnectApprovalPendingError
    | EnvironmentAuth.ServerAuthInternalError
  >;
}>("t3/auth/ConnectRenewal", {
  defaultValue: () => ({
    renew: () => Effect.fail(new EnvironmentAuth.ServerAuthInvalidCredentialError({})),
  }),
}) {}

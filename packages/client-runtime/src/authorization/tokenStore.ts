import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { RelayManagedEndpoint } from "@t3tools/contracts/relay";
import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { ConnectionAttemptError } from "../connection/model.ts";

export class RemoteDpopAccessToken extends Schema.Class<RemoteDpopAccessToken>(
  "@t3tools/client-runtime/authorization/RemoteDpopAccessToken",
)({
  environmentId: EnvironmentId,
  accountId: Schema.optionalKey(Schema.String),
  label: Schema.String,
  endpoint: RelayManagedEndpoint,
  accessToken: Schema.String,
  expiresAtEpochMs: Schema.Number,
  dpopThumbprint: Schema.String,
  /** Its tunnel gave no answer, so only direct addresses still use it. */
  tunnelFailed: Schema.optionalKey(Schema.Boolean),
}) {}

export class RemoteDpopAccessTokenStore extends Context.Service<
  RemoteDpopAccessTokenStore,
  {
    readonly get: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<Option.Option<RemoteDpopAccessToken>, ConnectionAttemptError>;
    /**
     * Ends once `get` returns the token. A store that saves it later repeats a failed save itself.
     * A failure means the store kept nothing, and then the caller keeps the token and tries again.
     */
    readonly put: (token: RemoteDpopAccessToken) => Effect.Effect<void, ConnectionAttemptError>;
    /**
     * Saves the token only while the stored one still is `expectedAccessToken`, or none, and returns
     * whether it saved. Writes nothing otherwise. Nothing may write between the comparison and the
     * save: a store that others write too compares in storage, one of its own may use its copy.
     */
    readonly putIfUnchanged: (
      token: RemoteDpopAccessToken,
      expectedAccessToken: string | undefined,
    ) => Effect.Effect<boolean, ConnectionAttemptError>;
    readonly remove: (environmentId: EnvironmentId) => Effect.Effect<void, ConnectionAttemptError>;
    /** Marks the token saved by now, which another tab can have replaced, if it has this tunnel. */
    readonly markTunnelFailed: (
      environmentId: EnvironmentId,
      tunnelUrl: string,
    ) => Effect.Effect<void, ConnectionAttemptError>;
  }
>()("@t3tools/client-runtime/authorization/tokenStore/RemoteDpopAccessTokenStore") {}

export const make = (service: RemoteDpopAccessTokenStore["Service"]) =>
  RemoteDpopAccessTokenStore.of(service);

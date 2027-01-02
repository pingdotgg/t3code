import * as Context from "effect/Context";
import type * as Effect from "effect/Effect";
import type * as Option from "effect/Option";

import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";

import type { ConnectionCredential } from "./catalog.ts";
import type { ConnectionAttemptError } from "./model.ts";

export class ConnectionCredentialStore extends Context.Service<
  ConnectionCredentialStore,
  {
    readonly get: (
      connectionId: string,
    ) => Effect.Effect<Option.Option<ConnectionCredential>, ConnectionAttemptError>;
    readonly put: (
      connectionId: string,
      credential: ConnectionCredential,
    ) => Effect.Effect<void, ConnectionAttemptError>;
    readonly remove: (connectionId: string) => Effect.Effect<void, ConnectionAttemptError>;
    /** The host key this device trusts for an environment's encrypted tunnel. */
    readonly getHostPin: (
      environmentId: EnvironmentId,
    ) => Effect.Effect<Option.Option<string>, ConnectionAttemptError>;
    /** `onlyIfUnset` keeps a key already saved, checked and written in one step. */
    readonly putHostPin: (
      environmentId: EnvironmentId,
      pin: string,
      options?: { readonly onlyIfUnset?: boolean },
    ) => Effect.Effect<void, ConnectionAttemptError>;
  }
>()("@t3tools/client-runtime/connection/credentialStore/ConnectionCredentialStore") {}

export const make = (service: ConnectionCredentialStore["Service"]) =>
  ConnectionCredentialStore.of(service);

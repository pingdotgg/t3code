import {
  AuthRelayReadScope,
  AuthRelayConfigureScope,
  AuthRelayWriteScope,
  EnvironmentHttpApi,
  EnvironmentHttpBadRequestError,
  EnvironmentHttpInternalServerError,
  type SpacetimeLinkUnavailableError,
} from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { requireEnvironmentScope } from "../auth/http.ts";
import * as ConnectReachability from "./ConnectReachability.ts";
import * as RemoteAccess from "./RemoteAccess.ts";

const failEnvironmentCloudInternalError =
  (message: string) =>
  (cause: unknown): Effect.Effect<never, EnvironmentHttpInternalServerError> =>
    Effect.logError(message, { cause }).pipe(
      Effect.flatMap(() => Effect.fail(new EnvironmentHttpInternalServerError({ message }))),
    );

const failSpacetimeUnavailable = (error: SpacetimeLinkUnavailableError) =>
  Effect.fail(new EnvironmentHttpBadRequestError({ message: error.message }));

const cloudLinkStateHandler = Effect.fn("environment.cloud.linkState")(
  function* (remoteAccess: RemoteAccess.RemoteAccess["Service"]) {
    const principal = yield* requireEnvironmentScope(AuthRelayReadScope);
    const state = yield* remoteAccess.linkState;
    // Linking also writes relay preferences, so configure alone cannot finish it.
    const linkableHere =
      principal.scopes.has(AuthRelayConfigureScope) && principal.scopes.has(AuthRelayWriteScope);
    return { ...state, linkableHere };
  },
  Effect.catchIf(
    ServerSecretStore.isSecretStoreError,
    failEnvironmentCloudInternalError("Could not read the remote access setting."),
  ),
);

/** Runs a remote access change for a caller with `scope`. */
const writeRemoteAccess = <A>(
  span: string,
  scope: typeof AuthRelayConfigureScope | typeof AuthRelayWriteScope,
  change: Effect.Effect<A, SpacetimeLinkUnavailableError | ServerSecretStore.SecretStoreError>,
) =>
  requireEnvironmentScope(scope).pipe(
    Effect.andThen(change),
    Effect.catchTags({ SpacetimeLinkUnavailableError: failSpacetimeUnavailable }),
    Effect.catchIf(
      ServerSecretStore.isSecretStoreError,
      failEnvironmentCloudInternalError("Could not save the remote access setting."),
    ),
    Effect.withSpan(span),
  );

export const layer = HttpApiBuilder.group(
  EnvironmentHttpApi,
  "connect",
  Effect.fnUntraced(function* (handlers) {
    const remoteAccess = yield* RemoteAccess.RemoteAccess;
    const reachability = yield* ConnectReachability.ConnectReachability;
    return handlers
      .handle("linkState", () => cloudLinkStateHandler(remoteAccess))
      .handle("checkReachability", () =>
        requireEnvironmentScope(AuthRelayReadScope).pipe(
          Effect.andThen(reachability.check),
          Effect.withSpan("environment.cloud.checkReachability"),
        ),
      )
      .handle("remoteAccess", ({ payload }) =>
        // Changing remote access is for admin sessions.
        writeRemoteAccess(
          "environment.cloud.remoteAccess",
          AuthRelayConfigureScope,
          remoteAccess.setEnabled(payload.enabled),
        ),
      )
      .handle("webhookHold", ({ payload }) =>
        writeRemoteAccess(
          "environment.cloud.webhookHold",
          AuthRelayWriteScope,
          remoteAccess.setWebhookHold(payload.enabled),
        ),
      )
      .handle("unlink", () =>
        writeRemoteAccess("environment.cloud.unlink", AuthRelayWriteScope, remoteAccess.unlink),
      );
  }),
);

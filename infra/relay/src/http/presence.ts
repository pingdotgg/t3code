import { RELAY_PRESENCE_PATH, RELAY_PRESENCE_PROTOCOL } from "@t3tools/contracts/relay";
import * as Effect from "effect/Effect";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Option from "effect/Option";

import * as ActivityObjects from "../activity/ActivityObjects.ts";
import * as PermissionOutbox from "../activity/PermissionOutbox.ts";
import type { PresenceVisitor } from "../activity/PresenceStore.ts";
import * as IdentityProvider from "../auth/IdentityProvider.ts";
import * as RelayConfiguration from "../Config.ts";
import * as EnvironmentCredentials from "../environments/EnvironmentCredentials.ts";
import { verifyRelayClientBearerToken } from "./Api.ts";

export const isPresenceRequest = (request: { readonly url: string }) =>
  new URL(request.url, "http://relay").pathname === RELAY_PRESENCE_PATH;

/** Browsers can't set headers, so they offer the token as the subprotocol after the relay's own. */
const offeredToken = (protocols: string | undefined) => {
  const [protocol, token] = (protocols ?? "").split(",").map((part) => part.trim());
  return protocol === RELAY_PRESENCE_PROTOCOL ? token : undefined;
};

const refuse = (status: number) => HttpServerResponse.empty({ status });

/**
 * Runs ahead of the router: middleware that adds a response header would lose the socket, and its
 * request spans would record the client's token.
 */
export const handlePresence = Effect.gen(function* () {
  const { presenceEnabled = false, relayIssuer } = yield* RelayConfiguration.RelayConfiguration;
  if (!presenceEnabled) return refuse(404);
  const request = yield* HttpServerRequest.HttpServerRequest;
  if (request.headers.upgrade?.toLowerCase() !== "websocket") return refuse(426);

  const token =
    request.headers.authorization?.replace(/^Bearer /i, "") ??
    offeredToken(request.headers["sec-websocket-protocol"]) ??
    "";
  let userId: string | undefined;
  let visitor: PresenceVisitor = { role: "client" };
  if (token.startsWith(EnvironmentCredentials.ENVIRONMENT_CREDENTIAL_PREFIX)) {
    const { authenticate } = yield* EnvironmentCredentials.EnvironmentCredentials;
    // The socket outlives any cache, so an unlinked host must not get one from it.
    const host = Option.getOrUndefined(yield* authenticate(token, { fresh: true }));
    if (host === undefined) return refuse(401);
    userId = host.userId;
    const { environmentId, credentialId } = host;
    visitor = { role: "host", environmentId, credentialId, relayIssuer };
    // The account's object learns about link changes only once the account is copied to it.
    if (!host.isCopied) yield* (yield* PermissionOutbox.PermissionOutbox).enroll({ userId });
  } else {
    userId = yield* verifyRelayClientBearerToken(
      yield* RelayConfiguration.RelayConfiguration,
      yield* IdentityProvider.IdentityProvider,
      token,
    ).pipe(
      Effect.map(({ sub }) => sub),
      Effect.orElseSucceed(() => undefined),
    );
  }
  if (!userId) return refuse(401);
  yield* Effect.annotateCurrentSpan({ "relay.presence.role": visitor.role });
  return yield* (yield* ActivityObjects.ActivityObjects).openPresence({ userId, visitor, request });
}).pipe(
  Effect.catch((error) =>
    Effect.logWarning("Could not open a presence connection", { error }).pipe(
      Effect.as(refuse(503)),
    ),
  ),
  Effect.withSpan("relay.presence.connect", { root: true }),
);

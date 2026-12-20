/**
 * `<img>`, `EventSource`, and `WebSocket` cannot set bearer or DPoP headers, so bearer and DPoP
 * connections mint a short-lived WebSocket ticket and pass it as `wsTicket`, the same way the
 * app's own `/ws` upgrade authenticates. Callers fetch a fresh one each time they (re)connect a
 * stream.
 */
import { SSH_BRIDGE_TICKET_QUERY_PARAM } from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { translatableMessage } from "../errors/translatable.ts";
import * as Effect from "effect/Effect";
import * as Redacted from "effect/Redacted";
import type { HttpClient } from "effect/http";

import { issueWebSocketTicketWithFallback } from "../authorization/remote.ts";
import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import { resolveBridgeApiTicket } from "../connection/bridgeHost.ts";
import type { PreparedConnection } from "../connection/model.ts";
import { environmentEndpointUrl } from "../environment/endpoint.ts";
import * as ManagedRelay from "../relay/managedRelay.ts";
import {
  RemoteEnvironmentAuthFetchError,
  type RemoteEnvironmentRequestError,
} from "../rpc/http.ts";
import { executeAuthenticatedEnvironmentHttpRequest } from "./environmentHttpAuth.ts";
import type { DeviceHubAccess } from "../device/hubAccess.ts";

export { type DeviceHubAccess, withDeviceHubQuery } from "../device/hubAccess.ts";

const TICKET_TIMEOUT_MS = 8_000;

/** Reusable across media requests until it expires; only for connections that send credentials. */
export const mintMediaTicket = Effect.fn("clientRuntime.state.mintMediaTicket")(function* (
  prepared: PreparedConnection,
) {
  const signer = yield* Effect.serviceOption(ManagedRelay.ManagedRelayDpopSigner);
  const remoteAuthorization = yield* Effect.serviceOption(
    RemoteEnvironmentAuthorization.RemoteEnvironmentAuthorization,
  );
  // Each attempt signs its own URL, so the bare-path fallback carries a matching DPoP proof.
  return yield* issueWebSocketTicketWithFallback("media", (use) =>
    executeAuthenticatedEnvironmentHttpRequest({
      prepared,
      signer,
      remoteAuthorization,
      group: "auth",
      method: "POST",
      url: (urls) =>
        use === undefined ? urls.webSocketTicket() : urls.webSocketTicketFor({ params: { use } }),
      timeoutMs: TICKET_TIMEOUT_MS,
      request: ({ client, headers }) =>
        use === undefined
          ? client.webSocketTicket({ headers })
          : client.webSocketTicketFor({ headers, params: { use } }),
    }),
  );
});

export const resolveDeviceHubAccess = Effect.fn("clientRuntime.state.resolveDeviceHubAccess")(
  function* (input: {
    readonly prepared: PreparedConnection;
    readonly hubBasePath: string;
  }): Effect.fn.Return<DeviceHubAccess, RemoteEnvironmentRequestError, HttpClient.HttpClient> {
    const media = input.prepared.mediaOrigins;
    const transport = input.prepared.browserMedia;
    if (transport) {
      const httpBase = "https://noise.invalid" + input.hubBasePath;
      const query: Record<string, string> = {};
      // Direct Noise authenticates at the session layer; bridged Host B over Noise still
      // carries `httpAuthorization` and requires Host B's own media `wsTicket`.
      if (input.prepared.httpAuthorization !== null) {
        const ticket = yield* mintMediaTicket(input.prepared);
        query.wsTicket = Redacted.value(ticket.ticket);
      }
      return {
        httpBase,
        wsBase: httpBase.replace(/^http/, "ws"),
        credentials: false,
        encrypted: true,
        query,
        transport,
      };
    }
    if (media) {
      const base = input.hubBasePath === "/api/device-hub" ? media.device : media.browser;
      const httpBase = base + input.hubBasePath;
      const query: Record<string, string> = {};
      if (input.prepared.httpAuthorization !== null) {
        const ticket = yield* mintMediaTicket(input.prepared);
        query.wsTicket = Redacted.value(ticket.ticket);
      }
      return {
        httpBase,
        wsBase: httpBase.replace(/^http/, "ws"),
        credentials: false,
        query,
        encrypted: true,
      };
    }
    if (input.prepared.transport === "noise")
      return yield* new RemoteEnvironmentAuthFetchError({
        ...translatableMessage(msg("Could not authorize the environment request.")),
        cause: "Encrypted media transport is unavailable",
      });
    const httpBase = environmentEndpointUrl(input.prepared.httpBaseUrl, input.hubBasePath);
    const wsBase = httpBase.replace(/^http/, "ws");
    const bridgeQuery: Record<string, string> = {};
    const bridgeTicket = yield* resolveBridgeApiTicket(input.prepared.bridgeAuth);
    if (bridgeTicket !== undefined) {
      bridgeQuery[SSH_BRIDGE_TICKET_QUERY_PARAM] = bridgeTicket;
    }
    if (input.prepared.httpAuthorization === null) {
      return { httpBase, wsBase, query: bridgeQuery, credentials: true };
    }
    const ticket = yield* mintMediaTicket(input.prepared);
    return {
      httpBase,
      wsBase,
      query: { ...bridgeQuery, wsTicket: Redacted.value(ticket.ticket) },
      credentials: false,
    };
  },
);

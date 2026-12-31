/**
 * `<img>`, `EventSource`, and `WebSocket` cannot set bearer or DPoP headers, so bearer and DPoP
 * connections mint a short-lived WebSocket ticket and pass it as `wsTicket`, the same way the
 * app's own `/ws` upgrade authenticates. Callers fetch a fresh one each time they (re)connect a
 * stream.
 */
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import type * as HttpClient from "effect/http/HttpClient";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import { issueWebSocketTicketWithFallback } from "../authorization/remote.ts";
import * as RemoteEnvironmentAuthorization from "../authorization/service.ts";
import type { PreparedConnection } from "../connection/model.ts";
import { environmentEndpointUrl } from "../environment/endpoint.ts";
import * as ManagedRelay from "../relay/managedRelay.ts";
import type { RemoteEnvironmentRequestError } from "../rpc/http.ts";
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

/**
 * Puts a fresh ticket into a media URL that was built earlier. It leaves the open stream's access
 * alone, because replacing that reconnects the stream.
 */
export function createMediaUrlRenewer<R, E>(input: {
  readonly runtime: Atom.AtomRuntime<HttpClient.HttpClient | R, E>;
  readonly registry: AtomRegistry.AtomRegistry;
  readonly preparedConnectionAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<Option.Option<PreparedConnection>>;
}) {
  const ticketAtom = Atom.family((environmentId: EnvironmentId) =>
    input.runtime
      .atom((get) => {
        const prepared = Option.getOrNull(get(input.preparedConnectionAtom(environmentId)));
        return prepared === null ? Effect.never : mintMediaTicket(prepared);
      })
      .pipe(Atom.withLabel(`media-url-ticket:${environmentId}`)),
  );

  return (environmentId: EnvironmentId, url: string): Promise<string> => {
    const renewed = new URL(url);
    // Cookie connections carry no ticket.
    if (!renewed.searchParams.has("wsTicket")) return Promise.resolve(url);
    const atom = ticketAtom(environmentId);
    input.registry.refresh(atom);
    return Effect.runPromise(
      AtomRegistry.getResult(input.registry, atom, { suspendOnWaiting: true }).pipe(
        Effect.map(({ ticket }) => {
          renewed.searchParams.set("wsTicket", Redacted.value(ticket));
          return renewed.toString();
        }),
        Effect.timeout("10 seconds"),
        Effect.orElseSucceed(() => url),
      ),
    );
  };
}

export const resolveDeviceHubAccess = Effect.fn("clientRuntime.state.resolveDeviceHubAccess")(
  function* (input: {
    readonly prepared: PreparedConnection;
    readonly hubBasePath: string;
  }): Effect.fn.Return<DeviceHubAccess, RemoteEnvironmentRequestError, HttpClient.HttpClient> {
    const httpBase = environmentEndpointUrl(input.prepared.httpBaseUrl, input.hubBasePath);
    const wsBase = httpBase.replace(/^http/, "ws");
    if (input.prepared.httpAuthorization === null) {
      return { httpBase, wsBase, query: {}, credentials: true };
    }
    const ticket = yield* mintMediaTicket(input.prepared);
    return {
      httpBase,
      wsBase,
      query: { wsTicket: Redacted.value(ticket.ticket) },
      credentials: false,
    };
  },
);

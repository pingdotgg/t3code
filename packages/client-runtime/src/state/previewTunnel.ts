import { SSH_BRIDGE_TICKET_QUERY_PARAM, type EnvironmentId } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import type { HttpClient } from "effect/http";
import { AsyncResult, Atom, AtomRegistry } from "effect/reactivity";

import { resolveBridgeApiTicket } from "../connection/bridgeHost.ts";
import type { PreparedConnection } from "../connection/model.ts";
import { environmentEndpointUrl } from "../environment/endpoint.ts";
import { mintMediaTicket } from "./deviceHubAccess.ts";

const TICKET_REFRESH_MARGIN_MS = 30_000;

/**
 * Reads an environment's loopback tunnel URL (`/api/preview/tunnel` with a media ticket) for a
 * native webview proxy. Tickets are reused until shortly before they expire, and reading the
 * prepared connection re-mints for the route in use after a route switch.
 */
export function createPreviewTunnelUrlReader<R, E>(input: {
  readonly runtime: Atom.AtomRuntime<HttpClient.HttpClient | R, E>;
  readonly registry: AtomRegistry.AtomRegistry;
  readonly preparedConnectionAtom: (
    environmentId: EnvironmentId,
  ) => Atom.Atom<Option.Option<PreparedConnection>>;
}) {
  const accessAtom = Atom.family((environmentId: EnvironmentId) =>
    input.runtime
      .atom((get) => {
        const prepared = Option.getOrNull(get(input.preparedConnectionAtom(environmentId)));
        // Mid-reconnect, wait for the connection rather than refuse the page; the read times out.
        if (prepared === null) return Effect.never;
        // Direct Noise tunnels authenticate via the Noise session; bridged Host B over Noise
        // still carries `httpAuthorization` and needs Host B's own media `wsTicket`.
        if (prepared.mediaOrigins && prepared.httpAuthorization === null)
          return Effect.succeed({
            url: prepared.mediaOrigins.tunnel.replace(/^http/, "ws") + "/api/preview/tunnel",
            expiresAtMillis: Infinity,
          });
        if (prepared.httpAuthorization === null) return Effect.succeed(null);
        return mintMediaTicket(prepared).pipe(
          Effect.flatMap((ticket) =>
            Effect.gen(function* () {
              const url = new URL(
                environmentEndpointUrl(prepared.httpBaseUrl, "/api/preview/tunnel").replace(
                  /^http/,
                  "ws",
                ),
              );
              url.searchParams.set("wsTicket", Redacted.value(ticket.ticket));
              const bridgeTicket = yield* resolveBridgeApiTicket(prepared.bridgeAuth);
              if (bridgeTicket !== undefined) {
                url.searchParams.set(SSH_BRIDGE_TICKET_QUERY_PARAM, bridgeTicket);
              }
              return {
                url: url.toString(),
                expiresAtMillis: DateTime.toEpochMillis(ticket.expiresAt),
              };
            }),
          ),
        );
      })
      .pipe(Atom.setIdleTTL(60_000), Atom.withLabel(`preview-tunnel-access:${environmentId}`)),
  );

  return (environmentId: EnvironmentId): Promise<string | null> =>
    Effect.runPromise(
      Effect.gen(function* () {
        const atom = accessAtom(environmentId);
        const current = input.registry.get(atom);
        const now = yield* Clock.currentTimeMillis;
        const reusable =
          AsyncResult.isSuccess(current) &&
          current.value !== null &&
          current.value.expiresAtMillis - now > TICKET_REFRESH_MARGIN_MS;
        if (!reusable && !current.waiting) input.registry.refresh(atom);
        const access = yield* AtomRegistry.getResult(input.registry, atom, {
          suspendOnWaiting: true,
        });
        return access?.url ?? null;
      }).pipe(
        Effect.timeout("10 seconds"),
        Effect.orElseSucceed(() => null),
      ),
    );
}

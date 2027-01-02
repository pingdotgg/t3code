import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import type * as HttpClient from "effect/http/HttpClient";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";

import type { PreparedConnection } from "../connection/model.ts";
import { environmentEndpointUrl } from "../environment/endpoint.ts";
import type { PreviewStreamFileChooser } from "../preview/serverBrowserStream.ts";
import { mintMediaTicket } from "./deviceHubAccess.ts";

const TICKET_REFRESH_MARGIN_MS = 30_000;

/**
 * Reads an environment's loopback tunnel URL (`/api/preview/tunnel` with a media ticket) for a
 * native webview proxy. Tickets are reused until shortly before they expire, and reading the
 * prepared connection re-mints for the route in use after a route switch. `fresh` skips the reuse.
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
        // The proxy cannot send cookies, so only ticketed connections tunnel.
        if (prepared.httpAuthorization === null) return Effect.succeed(null);
        return mintMediaTicket(prepared).pipe(
          Effect.map((ticket) => {
            const url = new URL(
              environmentEndpointUrl(prepared.httpBaseUrl, "/api/preview/tunnel").replace(
                /^http/,
                "ws",
              ),
            );
            url.searchParams.set("wsTicket", Redacted.value(ticket.ticket));
            return {
              url: url.toString(),
              expiresAtMillis: DateTime.toEpochMillis(ticket.expiresAt),
            };
          }),
        );
      })
      .pipe(Atom.setIdleTTL(60_000), Atom.withLabel(`preview-tunnel-access:${environmentId}`)),
  );

  return (environmentId: EnvironmentId, fresh = false): Promise<string | null> =>
    Effect.runPromise(
      Effect.gen(function* () {
        const atom = accessAtom(environmentId);
        const current = input.registry.get(atom);
        const now = yield* Clock.currentTimeMillis;
        const reusable =
          !fresh &&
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

/**
 * Moves a file chooser to the tunnel URL's address and ticket, which belong to one connection. The
 * ticket the stream connected with expires while the stream stays open.
 */
export function renewFileChooser(
  chooser: PreviewStreamFileChooser,
  tunnelUrl: string | null,
): PreviewStreamFileChooser {
  if (tunnelUrl === null) return chooser;
  const tunnel = new URL(tunnelUrl.replace(/^ws/, "http"));
  const upload = new URL(chooser.uploadUrl);
  tunnel.pathname = upload.pathname;
  for (const [key, value] of upload.searchParams)
    if (key !== "wsTicket") tunnel.searchParams.set(key, value);
  return { ...chooser, uploadUrl: tunnel.toString() };
}

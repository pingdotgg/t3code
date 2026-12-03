import * as NodeDns from "node:dns";
import type * as NodeNet from "node:net";
import * as NodeHttpClient from "@effect/platform-node/NodeHttpClient";
import { isPublicFaviconHost, normalizeHostname } from "@t3tools/shared/hostClassification";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Predicate from "effect/Predicate";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import type * as HttpClientRequest from "effect/http/HttpClientRequest";

/** Why the gateway won't send a request to this URL, or `undefined` when it may. */
export const urlRefusal = (url: URL): string | undefined => {
  if (url.protocol !== "https:") return "Avalon Flow connects only over https.";
  if (url.username !== "" || url.password !== "")
    return "A connection's address can't carry a name or password; use the key field.";
  const host = normalizeHostname(url.hostname);
  const literal = host.includes(":") || /^[\d.]+$/.test(host);
  // A name is checked again on the address it resolves to; a literal never resolves.
  if (literal ? !isPublicFaviconHost(host) : !isPublicName(host))
    return "Avalon Flow connects only to public internet addresses, not to this machine or its networks.";
  return undefined;
};

const isPublicName = (host: string) =>
  host.includes(".") &&
  !["localhost", "local", "internal", "home.arpa", "ts.net"].some(
    (suffix) => host === suffix || host.endsWith(`.${suffix}`),
  );

/** Loopback, private, link-local, CGNAT and tailnet, ULA, multicast, unspecified: all refused. */
const addressRefused = (address: string) => !isPublicFaviconHost(address);

// @effect-diagnostics-next-line extendsNativeError:off -- Node's lookup callback takes an Error.
export class EgressRefused extends Error {
  override readonly name = "EgressRefused";
}

type Resolve = (
  hostname: string,
  options: NodeDns.LookupAllOptions,
  callback: (error: NodeJS.ErrnoException | null, addresses: Array<NodeDns.LookupAddress>) => void,
) => void;

/**
 * A `lookup` for the sockets the gateway opens: it refuses a name when any address it resolves
 * to is not public, so the check holds on the address actually connected to, rebinding or not.
 */
export const guardedLookup =
  (resolve: Resolve): NodeNet.LookupFunction =>
  (hostname, options, callback) => {
    resolve(hostname, { ...options, all: true }, (error, addresses) => {
      if (error !== null) return callback(error, "", 4);
      const refused = addresses.find((entry) => addressRefused(entry.address));
      if (refused !== undefined || addresses.length === 0)
        return callback(
          Object.assign(
            new EgressRefused(
              "Avalon Flow connects only to public internet addresses, not to this machine or its networks.",
            ),
            { code: "EKINEGRESS" },
          ),
          "",
          4,
        );
      if (options.all === true) return callback(null, addresses);
      const [first] = addresses;
      return callback(null, first!.address, first!.family);
    });
  };

const refuse = (request: HttpClientRequest.HttpClientRequest, description: string) =>
  new HttpClientError.HttpClientError({
    reason: new HttpClientError.TransportError({ request, description }),
  });

/** Every gateway request: a checked URL going in, and no redirect ever followed coming out. */
export const guard = (client: HttpClient.HttpClient): HttpClient.HttpClient =>
  client.pipe(
    HttpClient.mapRequestEffect((request) => {
      const reason = URL.canParse(request.url) ? urlRefusal(new URL(request.url)) : "Not a URL.";
      return reason === undefined ? Effect.succeed(request) : Effect.fail(refuse(request, reason));
    }),
    HttpClient.transformResponse(
      Effect.flatMap((response) =>
        response.status >= 300 && response.status < 400
          ? Effect.fail(
              refuse(
                response.request,
                `The server answered with a redirect (${response.status}); Avalon Flow doesn't follow them.`,
              ),
            )
          : Effect.succeed(response),
      ),
    ),
  );

/** Guards whichever client is beneath: Node HTTP in the server, a fake server in tests. */
export const guarded = Layer.effect(
  HttpClient.HttpClient,
  Effect.gen(function* () {
    return guard(yield* HttpClient.HttpClient);
  }),
);

export const EGRESS_CONNECT_TIMEOUT_CODE = "EKINCONNECTTIMEOUT";

const layerAgentWithConnectDeadline = (lookup: NodeNet.LookupFunction) =>
  Layer.effect(
    NodeHttpClient.HttpAgent,
    Effect.gen(function* () {
      const agent = yield* NodeHttpClient.makeAgent({ lookup, keepAlive: true });
      const runFork = Effect.runForkWith(yield* Effect.context<never>());
      const boundConnect = (pool: typeof agent.http, connected: "connect" | "secureConnect") => {
        const open = pool.createConnection.bind(pool);
        pool.createConnection = (options, callback) => {
          const socket = open(options, callback);
          if (socket == null) return socket;
          const deadline = runFork(
            Effect.sleep("10 seconds").pipe(
              Effect.andThen(
                Effect.sync(() => {
                  socket.destroy(
                    Object.assign(new Error("Connection timed out"), {
                      code: EGRESS_CONNECT_TIMEOUT_CODE,
                    }),
                  );
                }),
              ),
            ),
          );
          const clear = () => {
            deadline.interruptUnsafe();
            socket.off(connected, clear);
            socket.off("close", clear);
          };
          socket.once(connected, clear);
          socket.once("close", clear);
          return socket;
        };
      };
      boundConnect(agent.http, "connect");
      boundConnect(agent.https, "secureConnect");
      return agent;
    }),
  );

// The Node client follows no redirects and does not import undici into the single executable.
export const layerWithGuardedLookup = (resolve: Resolve) =>
  HttpClient.layerMergedContext(
    NodeHttpClient.makeNodeHttp.pipe(
      Effect.map(
        HttpClient.transform((response, request) =>
          response.pipe(
            Effect.catchDefect((cause) =>
              Predicate.hasProperty(cause, "code") &&
              (cause.code === "ERR_INVALID_CHAR" || cause.code === "ERR_HTTP_INVALID_HEADER_VALUE")
                ? Effect.fail(
                    new HttpClientError.HttpClientError({
                      reason: new HttpClientError.TransportError({ request, cause }),
                    }),
                  )
                : Effect.die(cause),
            ),
          ),
        ),
      ),
    ),
  ).pipe(Layer.provide(layerAgentWithConnectDeadline(guardedLookup(resolve))));

/** The gateway's only way out. */
export const layer = guarded.pipe(Layer.provide(layerWithGuardedLookup(NodeDns.lookup)));

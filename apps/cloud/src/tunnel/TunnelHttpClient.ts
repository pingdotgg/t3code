// oxlint-disable effecttsgo/node-builtin-import -- turns a Node stream into a web response.
import * as NodeStream from "node:stream";

import * as Effect from "effect/Effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";

import * as CloudConfig from "../config.ts";
import { endpointKeyFromHost } from "../environments/TunnelAllocations.ts";
import { failureResponse } from "./TunnelProxy.ts";
import { TunnelStreamError } from "./Tunnel.ts";
import * as TunnelRegistry from "./TunnelRegistry.ts";

const BODILESS = new Set([204, 205, 304]);

/**
 * Calls linked machines through their live tunnel, without leaving the process. It reaches nothing
 * else, so an endpoint a user supplied cannot point the cloud at another host.
 */
export const layer = Layer.effect(
  HttpClient.HttpClient,
  Effect.gen(function* () {
    const config = yield* CloudConfig.CloudConfig;
    const registry = yield* TunnelRegistry.TunnelRegistry;
    return HttpClient.make((request, url, signal) =>
      Effect.promise(async () => {
        try {
          const endpointKey = endpointKeyFromHost(config, url.host);
          const tunnel = endpointKey === null ? undefined : registry.get(endpointKey);
          if (!tunnel) throw new TunnelStreamError({ code: "tunnel_closed" });
          const body = request.body._tag === "Uint8Array" ? request.body.body : new Uint8Array();
          const stream = tunnel.openHttp(
            {
              method: request.method,
              path: url.pathname + url.search,
              // Replaced, not appended: Node refuses a request that names its length twice.
              headers: Object.entries({
                ...request.headers,
                host: url.host,
                "content-length": String(body.byteLength),
              }),
            },
            "cloud",
          );
          signal.addEventListener("abort", () => stream.destroy(), { once: true });
          stream.end(body);
          const { status, headers } = await stream.response;
          return new Response(
            BODILESS.has(status) ? null : (NodeStream.Readable.toWeb(stream) as ReadableStream),
            { status, headers: headers.map(([name, value]): [string, string] => [name, value]) },
          );
        } catch (error) {
          const { status, detail } = failureResponse(error);
          return new Response(detail, { status });
        }
      }).pipe(Effect.map((response) => HttpClientResponse.fromWeb(request, response))),
    );
  }),
);

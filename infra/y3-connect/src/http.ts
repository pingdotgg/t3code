import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import {
  Y3_CONNECT_PATHS,
  Y3ConnectBindRequest,
  Y3ConnectHostToken,
  type Y3ConnectDescriptor,
} from "@t3tools/contracts/y3Connect";
import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";

import { createGateway } from "./Gateway.ts";
import * as HostBindings from "./HostBindings.ts";
import type { GatewayRoute } from "./routing.ts";

const headers = { "cache-control": "no-store" };
const readBinding = HttpServerRequest.schemaBodyJson(Y3ConnectBindRequest);
const isHostToken = Schema.is(Y3ConnectHostToken);

const bind = Effect.fn("Y3Connect.http.bind")(function* (
  bindings: HostBindings.HostBindings["Service"],
  routesByEnvironment: ReadonlyMap<string, GatewayRoute>,
) {
  const input = yield* readBinding.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(4096)),
    Effect.option,
  );
  if (input._tag === "None") {
    return HttpServerResponse.empty({ status: 400, headers });
  }
  const route = routesByEnvironment.get(input.value.environmentId);
  const host =
    route || routesByEnvironment.size === 0
      ? yield* bindings.bind(input.value, route ?? null)
      : null;
  return host === null
    ? HttpServerResponse.empty({ status: 401, headers })
    : HttpServerResponse.jsonUnsafe(host, { headers });
});

const self = Effect.fn("Y3Connect.http.self")(function* (
  bindings: HostBindings.HostBindings["Service"],
) {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const token = request.headers.authorization?.match(/^Bearer (\S+)$/iu)?.[1];
  if (!isHostToken(token)) {
    return HttpServerResponse.empty({ status: 401, headers });
  }
  const host = yield* bindings.findHost(token);
  return host === null
    ? HttpServerResponse.empty({ status: 401, headers })
    : HttpServerResponse.jsonUnsafe(host, { headers });
});

export const makeGateway = Effect.fn("Y3Connect.makeGateway")(function* (input: {
  routes: ReadonlyMap<string, GatewayRoute>;
  webDistDir?: string;
  forceGatewayWeb?: boolean;
}) {
  const bindings = yield* HostBindings.HostBindings;
  const scope = yield* Scope.Scope;
  const app = yield* HttpRouter.toHttpEffect(routes(input.routes.values()));
  const control = yield* NodeHttpServer.makeHandler(app, { scope });
  const run = Effect.runPromiseWith(yield* Effect.context<never>());
  return yield* Effect.acquireRelease(
    Effect.sync(() =>
      createGateway({ ...input, control, authorize: (token) => run(bindings.findHost(token)) }),
    ),
    (gateway) => Effect.promise(gateway.close),
  );
});

const descriptor = { service: "y3-connect", version: 1 } satisfies typeof Y3ConnectDescriptor.Type;
export function routes(publicRoutes: Iterable<GatewayRoute>) {
  const routesByEnvironment = new Map(
    [...publicRoutes].map((route) => [route.environmentId, route]),
  );
  return Layer.effectDiscard(
    Effect.gen(function* () {
      const router = yield* HttpRouter.HttpRouter;
      const bindings = yield* HostBindings.HostBindings;
      yield* router.add(
        "GET",
        Y3_CONNECT_PATHS.descriptor,
        HttpServerResponse.jsonUnsafe(descriptor, { headers }),
      );
      yield* router.add("POST", Y3_CONNECT_PATHS.bind, bind(bindings, routesByEnvironment));
      yield* router.add("GET", Y3_CONNECT_PATHS.host, self(bindings));
    }),
  );
}

import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as HttpEffect from "effect/http/HttpEffect";
import * as HttpIncomingMessage from "effect/http/HttpIncomingMessage";
import * as HttpMethod from "effect/http/HttpMethod";
import * as HttpMiddleware from "effect/http/HttpMiddleware";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";

import { INVITATION_HEADER } from "../auth/auth.ts";
import * as AuthService from "../auth/AuthService.ts";
import * as CloudConfig from "../config.ts";
import * as ScimRouter from "../scim/router.ts";
import * as AdminApi from "./adminApi.ts";
import * as ChatOpsRoute from "./chatOps.ts";
import * as CloudApi from "./cloudApi.ts";
import * as PolicyJwt from "./policyJwt.ts";
import * as RelayApi from "./relayApi.ts";
import * as SignInApi from "./signInApi.ts";

const layerAuthRoutes = HttpRouter.use(
  Effect.fnUntraced(function* (router) {
    const auth = yield* AuthService.AuthService;
    yield* router.add(
      "*",
      "/api/auth/*",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        if (!HttpMethod.hasBody(request.method)) {
          return yield* HttpEffect.fromWebHandler(auth.handler);
        }
        // Read here, because a body that is streamed to a web handler has no limit.
        const body = yield* request.arrayBuffer;
        return yield* HttpEffect.fromWebHandler(({ url, method, headers, signal }) =>
          auth.handler(new Request(url, { method, headers, signal, body })),
        );
      }),
    );
  }),
);

/** Issue links work in any browser: they open the issue in the web app. */
const layerIssueRedirect = HttpRouter.use(
  Effect.fnUntraced(function* (router) {
    const { webOrigins, publicOrigin } = yield* CloudConfig.CloudConfig;
    yield* router.add(
      "GET",
      "/cabricode/issue/:key",
      HttpRouter.params.pipe(
        Effect.map(({ key = "" }) => {
          const search = new URLSearchParams({ q: key, status: "all" });
          return HttpServerResponse.redirect(`${webOrigins[0] ?? publicOrigin}/issues?${search}`);
        }),
      ),
    );
  }),
);

const layerNotFound = HttpRouter.add("*", "/*", HttpServerResponse.empty({ status: 404 }));

const NATIVE_ORIGIN = /^cabricode(-dev|-preview)?:\/\//;
const MAX_AGE_SECONDS = 86_400;

const layerCors = HttpRouter.middleware(
  Effect.gen(function* () {
    const { webOrigins } = yield* CloudConfig.CloudConfig;
    // Only these requests carry the session cookie.
    const authCors = HttpMiddleware.cors({
      allowedOrigins: (origin) => webOrigins.includes(origin) || NATIVE_ORIGIN.test(origin),
      allowedMethods: ["GET", "POST", "OPTIONS"],
      allowedHeaders: ["authorization", "content-type", INVITATION_HEADER],
      exposedHeaders: ["set-auth-token", "x-retry-after"],
      credentials: true,
      maxAge: MAX_AGE_SECONDS,
    });
    // The rest takes bearer and DPoP tokens, never a cookie, so any origin may call it.
    const apiCors = HttpMiddleware.cors({
      allowedMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
      allowedHeaders: ["authorization", "b3", "traceparent", "content-type", "dpop"],
      exposedHeaders: ["traceparent", "www-authenticate", "retry-after"],
      maxAge: MAX_AGE_SECONDS,
    });
    return (httpEffect) =>
      Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) =>
        (request.url.startsWith("/api/auth/") || SignInApi.isCookieRoute(request.url)
          ? authCors
          : apiCors)(httpEffect),
      );
  }),
  { global: true },
);

/** Of every request, unless its route sets another limit. Larger ones are answered 413. */
const MAX_BODY_BYTES = 1024 * 1024;
const layerBodyLimit = HttpRouter.middleware(
  Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(MAX_BODY_BYTES)),
  { global: true },
);

/** Every route the cloud serves on its own hostname. */
export const layer = Layer.mergeAll(
  RelayApi.layer,
  CloudApi.layer,
  AdminApi.layer,
  SignInApi.layer,
  PolicyJwt.layer,
  ChatOpsRoute.layer,
  ScimRouter.layer,
  layerAuthRoutes,
  layerIssueRedirect,
  layerNotFound,
).pipe(
  Layer.provide([layerCors, layerBodyLimit]),
  // Delegated ids exceed the router's 100 characters.
  Layer.provide(Layer.succeed(HttpRouter.RouterConfig, { maxParamLength: 512 })),
);

// oxlint-disable effecttsgo/node-builtin-import -- Exercise the same raw Node connection handoff as production.
import * as NodeHttp from "node:http";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import { forwardIroh, hostIroh } from "@t3tools/iroh";
import { DESKTOP_READINESS_PROOF_PATH } from "@t3tools/shared/desktopReadinessProof";
import * as Effect from "effect/Effect";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as Layer from "effect/Layer";

import { deriveAuthClientMetadata, isDirectRouteRequest } from "../auth/utils.ts";
import * as ServerConfig from "../config.ts";
import * as ServerHttp from "../http.ts";
import * as Ingress from "./ingress.ts";

it.live("keeps iroh remote on the HTTP listener even with a loopback Host", () =>
  Effect.gen(function* () {
    const server = NodeHttp.createServer();
    const config = yield* ServerConfig.ServerConfig;
    const app = Layer.mergeAll(
      ServerHttp.layerDesktopReadinessProofRoute,
      ServerHttp.layerStaticAndDevRoute,
      HttpRouter.add(
        "GET",
        "/route",
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const client = deriveAuthClientMetadata({ request });
          return HttpServerResponse.text(`${isDirectRouteRequest(request)}:${client.ipAddress}`);
        }),
      ),
    );
    yield* Layer.build(
      HttpRouter.serve(app, { disableListenLog: true, disableLogger: true }).pipe(
        Layer.provide(
          ServerConfig.layer({
            ...config,
            staticDir: config.baseDir,
            devUrl: new URL("http://127.0.0.1:5733"),
            desktopReadinessSecret: "test-launch",
          }),
        ),
        Layer.provide(NodeHttpServer.layer(() => server, { host: "127.0.0.1", port: 0 })),
      ),
    );
    const target = yield* Ingress.listen(server);
    const host = yield* Effect.acquireRelease(
      Effect.promise(() => hostIroh({ target, offline: true })),
      (value) => Effect.promise(() => value.close()),
    );
    const { endpointId, directAddresses = [] } = host.address();
    const forward = yield* Effect.acquireRelease(
      Effect.promise(() =>
        forwardIroh({
          offline: true,
          remote: {
            endpointId,
            directAddresses: directAddresses.map((a) => a.replace("0.0.0.0", "127.0.0.1")),
          },
        }),
      ),
      (value) => Effect.promise(() => value.close()),
    );
    const bound = server.address();
    if (!bound || typeof bound === "string") return yield* Effect.die("expected TCP");
    const client = yield* HttpClient.HttpClient;
    const get = (port: number, path: string, headers?: Record<string, string>) =>
      client.get(`http://127.0.0.1:${port}${path}`, { headers: headers ?? {} });
    const route = (port: number, headers?: Record<string, string>) =>
      get(port, "/route", headers).pipe(Effect.flatMap((r) => r.text));
    expect(yield* route(bound.port)).toBe("true:127.0.0.1");
    expect(yield* route(forward.port)).toBe("false:iroh");
    expect(yield* route(forward.port, { "x-forwarded-for": "100.64.0.2" })).toBe("false:iroh");
    const readiness = `${DESKTOP_READINESS_PROOF_PATH}?challenge=abc`;
    expect((yield* get(bound.port, readiness)).status).toBe(200);
    expect((yield* get(forward.port, readiness)).status).toBe(404);
    expect((yield* get(bound.port, "/")).status).toBe(302);
    expect((yield* get(forward.port, "/")).status).toBe(404);
  }).pipe(
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "manual" }),
    Effect.provide(
      ServerConfig.layerTest(process.cwd(), { prefix: "iroh-ingress-" }).pipe(
        Layer.provideMerge(NodeServices.layer),
        Layer.merge(NodeCrypto.layer),
        Layer.merge(FetchHttpClient.layer),
      ),
    ),
  ),
);

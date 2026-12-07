import { NodeHttpServer } from "@effect/platform-node";
import {
  AuthAccessTokenType,
  AuthEnvironmentBootstrapTokenType,
  AuthOrchestrationOperateScope,
  AuthOrchestrationReadScope,
  type AuthSessionId,
  AuthStandardClientScopes,
  AuthTokenExchangeGrantType,
  EnvironmentHttpApi,
  type ExecutionEnvironmentDescriptor,
} from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Ref from "effect/Ref";
import * as Stream from "effect/Stream";
import { Toolkit } from "effect/ai";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServer from "effect/http/HttpServer";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as HttpApiClient from "effect/http-api/HttpApiClient";

import { makeDpopKey } from "../auth/dpop.testkit.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as AuthHttp from "../auth/http.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpToolAccess from "../mcp/McpToolAccess.ts";
import * as PeerEnvironmentForward from "./PeerEnvironmentForward.ts";
import * as PeerLinks from "./PeerLinks.ts";
import {
  descriptorOf,
  layerEnvironmentAuth,
  layerLinkingEnvironment,
  linkTo,
  servePeer,
} from "./PeerLinks.testkit.ts";

const box = descriptorOf("environment-box", "Box");
/** What the box's owner lets the forward do there: threads, nothing else. */
const THREADS_ONLY = [AuthOrchestrationReadScope, AuthOrchestrationOperateScope];
const hub = descriptorOf("environment-hub", "Hub");
const NoTools = Toolkit.make();

const LARGE_CHUNK = new Uint8Array(64 * 1024).map((_, index) => index % 251);
const LARGE_CHUNKS = 256;

class BoxAuthApi extends HttpApi.make("environment").add(EnvironmentHttpApi.groups.auth) {}

/** The box's own routes a forwarded client uses, recording what reached them. */
const boxRoutes = Effect.gen(function* () {
  const seen = yield* Ref.make<ReadonlyArray<Record<string, string | null>>>([]);
  const release = yield* Deferred.make<void>();
  const record = Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const entry = {
      url: request.url,
      authorization: request.headers.authorization ?? null,
      cookie: request.headers.cookie ?? null,
      dpop: request.headers.dpop ?? null,
      origin: request.headers.origin ?? null,
    };
    yield* Ref.update(seen, (all) => [...all, entry]);
    return { request, entry };
  });
  const encoder = new TextEncoder();
  const routes = Layer.mergeAll(
    HttpApiBuilder.layer(BoxAuthApi).pipe(
      Layer.provide(AuthHttp.layer),
      Layer.provide(AuthHttp.layerAuthenticatedAuth),
    ),
    HttpRouter.add(
      "GET",
      "/api/test/echo",
      record.pipe(Effect.map(({ entry }) => HttpServerResponse.jsonUnsafe(entry))),
    ),
    // Answers as the box's own routes do: only to a session it holds.
    HttpRouter.add(
      "GET",
      "/api/test/whoami",
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const auth = yield* EnvironmentAuth.EnvironmentAuth;
        const session = yield* auth.authenticateHttpRequest(request).pipe(Effect.option);
        return Option.isSome(session)
          ? HttpServerResponse.jsonUnsafe({ scopes: session.value.scopes })
          : HttpServerResponse.empty({ status: 401 });
      }),
    ),
    HttpRouter.add(
      "GET",
      "/api/test/slow",
      record.pipe(
        Effect.as(
          HttpServerResponse.stream(
            Stream.concat(
              Stream.make(encoder.encode("first")),
              Stream.fromEffect(Deferred.await(release).pipe(Effect.as(encoder.encode("rest")))),
            ),
            { contentType: "text/plain" },
          ),
        ),
      ),
    ),
    HttpRouter.add(
      "GET",
      "/api/test/large",
      record.pipe(
        Effect.as(
          HttpServerResponse.stream(
            Stream.range(1, LARGE_CHUNKS).pipe(Stream.map(() => LARGE_CHUNK)),
            { contentType: "application/octet-stream" },
          ),
        ),
      ),
    ),
    HttpRouter.add(
      "POST",
      "/api/test/upload",
      record.pipe(
        Effect.flatMap(({ request }) =>
          request.stream.pipe(
            Stream.runFold(
              () => 0,
              (total, chunk) => total + chunk.length,
            ),
          ),
        ),
        Effect.map((bytes) => HttpServerResponse.jsonUnsafe({ bytes })),
      ),
    ),
    HttpRouter.add(
      "GET",
      "/ws",
      Effect.gen(function* () {
        const { request } = yield* record;
        const socket = yield* request.upgrade;
        yield* Effect.scoped(
          Effect.gen(function* () {
            const write = yield* socket.writer;
            const { pull } = yield* socket.reader;
            while (true) yield* write.writeAll(yield* pull);
          }),
        ).pipe(Effect.ignoreCause);
        return HttpServerResponse.empty();
      }),
    ),
  );
  return { routes, seen, release };
});

const serveBox = (descriptor: ExecutionEnvironmentDescriptor = box) =>
  Effect.gen(function* () {
    const { routes, seen, release } = yield* boxRoutes;
    const served = yield* servePeer(
      descriptor,
      McpHttpServer.toolkitRegistration(NoTools, McpToolAccess.toLayer(NoTools, {})),
      routes,
    );
    return { ...served, seen, release };
  });

/** The hub: its links, its own sessions, and the forward, served on a socket of its own. */
const makeHub = Effect.gen(function* () {
  const linking = yield* Layer.build(layerLinkingEnvironment(hub));
  const authContext = yield* Layer.build(layerEnvironmentAuth("t3-peer-forward-hub-auth-"));
  const auth = Context.get(authContext, EnvironmentAuth.EnvironmentAuth);
  const forwardContext = yield* PeerEnvironmentForward.layer.pipe(
    Layer.provide(Layer.succeedContext(linking)),
    Layer.provide(Layer.succeed(EnvironmentAuth.EnvironmentAuth, auth)),
    Layer.provide(FetchHttpClient.layer),
    Layer.build,
  );
  const served = yield* HttpRouter.serve(
    Layer.mergeAll(
      PeerEnvironmentForward.layerRoute,
      AuthHttp.layerForwardedSessionRoutes.pipe(Layer.provide(AuthHttp.layerAuthenticatedAuth)),
    ),
    { disableListenLog: true, disableLogger: true },
  ).pipe(
    // The forward's own client, not the one the test server binds to its socket.
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(Layer.succeedContext(forwardContext)),
    Layer.provide(Layer.succeedContext(authContext)),
    Layer.provideMerge(NodeHttpServer.layerTest),
    Layer.fresh,
    Layer.build,
  );
  const address = Context.get(served, HttpServer.HttpServer).address;
  if (address._tag === "UnixPathAddress") return yield* Effect.die("expected a TCP address");
  const url = `http://127.0.0.1:${address.port}`;
  return {
    url,
    auth,
    links: Context.get(linking, PeerLinks.PeerLinks),
    forward: Context.get(forwardContext, PeerEnvironmentForward.PeerEnvironmentForward),
  };
});

/** The box's owner mints a pairing code for the forward, as `t3 pair --scope ...` does there. */
const forwardCode = (b: { readonly auth: EnvironmentAuth.EnvironmentAuth["Service"] }) =>
  b.auth
    .createPairingLink({ scopes: THREADS_ONLY, label: "Hub forward" })
    .pipe(Effect.map((issued) => issued.credential));

/** Links the hub to the box below full access and gives the hub its forward code. */
const linkAndForward = Effect.fn("test.linkAndForward")(function* (
  h: Effect.Success<typeof makeHub>,
  b: Effect.Success<ReturnType<typeof serveBox>>,
  owner: { readonly sessionId: AuthSessionId },
) {
  yield* linkTo(h.links, b, "approval-required");
  return yield* h.forward.pairClient(
    { environmentId: box.environmentId, pairingCode: yield* forwardCode(b) },
    { sessionId: owner.sessionId, scopes: AuthStandardClientScopes },
  );
});

const nowSeconds = Clock.currentTimeMillis.pipe(Effect.map((now) => Math.floor(now / 1_000)));

/** A request as a client of the hub sends it; the test's own client is bound to the box's socket. */
const send = (
  url: string,
  options: {
    readonly method?: "GET" | "POST";
    readonly headers?: Record<string, string>;
    readonly body?: Uint8Array;
  } = {},
) =>
  HttpClient.execute(
    HttpClientRequest.make(options.method ?? "GET")(url).pipe(
      HttpClientRequest.setHeaders(options.headers ?? {}),
      options.body === undefined
        ? (request) => request
        : HttpClientRequest.bodyUint8Array(options.body, "application/octet-stream"),
    ),
  ).pipe(Effect.provide(FetchHttpClient.layer));

const statusOf = (url: string, headers?: Record<string, string>) =>
  send(url, headers === undefined ? {} : { headers }).pipe(
    Effect.map((response) => response.status),
  );

const jsonOf = (response: HttpClientResponse.HttpClientResponse) =>
  response.json.pipe(Effect.map((body) => body as Record<string, unknown>));

it.live(
  "a client paired at the forward reaches the linked environment's routes with the hub's session there",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const b = yield* serveBox();
        const h = yield* makeHub;
        // Linked below full access: the link only names and finds the box.
        yield* linkTo(h.links, b, "approval-required");
        const phone = yield* h.auth.issueSession({
          scopes: AuthStandardClientScopes,
          label: "Phone",
        });
        const ask = (pairingCode?: string) =>
          h.forward.pairClient(
            {
              environmentId: box.environmentId,
              ...(pairingCode === undefined ? {} : { pairingCode }),
            },
            { sessionId: phone.sessionId, scopes: AuthStandardClientScopes },
          );

        expect(yield* ask()).toMatchObject({ type: "unsupported", reason: "needs_code" });
        expect(yield* ask("not-a-code")).toMatchObject({
          type: "unsupported",
          reason: "code_refused",
        });
        const pairing = yield* ask(yield* forwardCode(b));
        if (pairing.type !== "credential") return yield* Effect.die(pairing);
        expect(pairing).toMatchObject({
          label: "Box",
          path: "/peers/environment-box/",
          scopes: THREADS_ONLY,
        });
        // Later clients need no code: the hub keeps the session it forwards with.
        expect(yield* ask()).toMatchObject({ type: "credential", scopes: THREADS_ONLY });
        const base = `${h.url}${pairing.path}`;

        // Read before the client holds a session, as every connection does.
        const descriptor = yield* send(`${base}.well-known/t3/environment`).pipe(
          Effect.flatMap(jsonOf),
        );
        expect(descriptor).toMatchObject({ environmentId: box.environmentId });

        // Redeemed at the forward's path, as a client paired there renews too: a session of the hub.
        const key = makeDpopKey();
        // The test's own client is bound to the box's socket; a client of the hub's is its own.
        const api = yield* HttpApiClient.make(BoxAuthApi, { baseUrl: base }).pipe(
          Effect.provide(FetchHttpClient.layer),
        );
        const exchanged = yield* api.auth.token({
          headers: {
            dpop: key.sign({
              method: "POST",
              url: `${base}oauth/token`,
              token: pairing.credential,
              iat: yield* nowSeconds,
            }),
          },
          payload: {
            grant_type: AuthTokenExchangeGrantType,
            subject_token: pairing.credential,
            subject_token_type: AuthEnvironmentBootstrapTokenType,
            requested_token_type: AuthAccessTokenType,
          },
        });
        expect(exchanged.token_type).toBe("DPoP");
        // The client's session holds what the box's owner granted the forward, and no more.
        expect(new Set(exchanged.scope.split(" "))).toEqual(new Set(THREADS_ONLY));
        const token = exchanged.access_token;
        // The code it redeemed is spent; the one asked for later waits for its client.
        expect(yield* h.auth.listPairingLinks()).toHaveLength(1);

        const echoUrl = `${base}api/test/echo`;
        const echoProof = key.sign({ method: "GET", url: echoUrl, token, iat: yield* nowSeconds });
        const echoResponse = yield* send(`${echoUrl}?page=2`, {
          headers: {
            authorization: `DPoP ${token}`,
            dpop: echoProof,
            cookie: "t3_session=hub-cookie",
            origin: h.url,
          },
        });
        const echo = { status: echoResponse.status, body: yield* jsonOf(echoResponse) };
        expect(echo.status).toBe(200);
        // Only the hub's own session there goes on; nothing of the client's.
        expect(echo.body).toMatchObject({
          url: "/api/test/echo?page=2",
          cookie: null,
          dpop: null,
          origin: null,
        });
        expect(echo.body.authorization).toMatch(/^Bearer /);
        expect(String(echo.body.authorization)).not.toContain(token);
        // There it is the session the box's owner granted the forward: threads only.
        const whoamiUrl = `${base}api/test/whoami`;
        const whoami = yield* send(whoamiUrl, {
          headers: {
            authorization: `DPoP ${token}`,
            dpop: key.sign({ method: "GET", url: whoamiUrl, token, iat: yield* nowSeconds }),
          },
        }).pipe(Effect.flatMap(jsonOf));
        expect(whoami).toEqual({ scopes: THREADS_ONLY });

        // A socket: a ticket of the hub, at the forward's path, then the upgrade there.
        const ticketUrl = `${base}api/auth/websocket-ticket/rpc`;
        const ticket = yield* api.auth.webSocketTicketFor({
          headers: {
            authorization: `DPoP ${token}`,
            dpop: key.sign({ method: "POST", url: ticketUrl, token, iat: yield* nowSeconds }),
          },
          params: { use: "rpc" },
        });
        const wsUrl = `${base}ws`;
        const socketUrl = new URL(wsUrl.replace(/^http/, "ws"));
        socketUrl.searchParams.set("wsTicket", Redacted.value(ticket.ticket));
        socketUrl.searchParams.set(
          "dpop",
          key.sign({
            method: "GET",
            url: wsUrl,
            token: Redacted.value(ticket.ticket),
            iat: yield* nowSeconds,
          }),
        );
        socketUrl.searchParams.set("clientSurface", "web");
        const echoed = yield* Effect.acquireUseRelease(
          Effect.sync(() => new WebSocket(socketUrl)),
          (socket) =>
            Effect.promise(
              () =>
                new Promise<string>((resolve, reject) => {
                  socket.addEventListener("open", () => socket.send("hello box"));
                  socket.addEventListener("message", ({ data }) => resolve(String(data)));
                  socket.addEventListener("error", () => reject(new Error("socket failed")));
                }),
            ),
          (socket) => Effect.sync(() => socket.close()),
        );
        expect(echoed).toBe("hello box");
        const upgrade = (yield* Ref.get(b.seen)).find((entry) => entry.url?.startsWith("/ws"));
        // The hub's ticket and proof stay at the hub; the client's own parameters go on.
        expect(upgrade?.url).toBe("/ws?clientSurface=web");
        expect(upgrade?.authorization).toBe(echo.body.authorization);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.live(
  "refuses a request without a session of the hub before it reaches the linked environment",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const b = yield* serveBox();
        const h = yield* makeHub;
        const owner = yield* h.auth.issueSession({ scopes: AuthStandardClientScopes });
        yield* linkAndForward(h, b, owner);
        const before = (yield* Ref.get(b.seen)).length;

        const echoUrl = `${h.url}/peers/environment-box/api/test/echo`;
        const anonymous = yield* statusOf(echoUrl);
        const forged = yield* statusOf(echoUrl, { authorization: "Bearer not-a-session" });
        expect([anonymous, forged]).toEqual([401, 401]);
        expect((yield* Ref.get(b.seen)).length).toBe(before);

        // A session holding less than the forward carries reaches nothing either.
        const reader = yield* h.auth.issueSession({ scopes: [AuthOrchestrationReadScope] });
        const narrow = yield* statusOf(echoUrl, { authorization: `Bearer ${reader.token}` });
        expect(narrow).toBe(403);
        expect((yield* Ref.get(b.seen)).length).toBe(before);
        expect(
          yield* h.forward.pairClient(
            { environmentId: box.environmentId },
            { sessionId: reader.sessionId, scopes: [AuthOrchestrationReadScope] },
          ),
        ).toMatchObject({ type: "unsupported", reason: "client_access" });

        // An environment the hub does not link to is not forwarded.
        const unlinked = yield* statusOf(`${h.url}/peers/environment-elsewhere/api/test/echo`, {
          authorization: `Bearer ${owner.token}`,
        });
        expect(unlinked).toBe(404);
      }),
    ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.live("streams bodies both ways as they arrive, without holding a slow or large one", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveBox();
      const h = yield* makeHub;
      const owner = yield* h.auth.issueSession({ scopes: AuthStandardClientScopes });
      yield* linkAndForward(h, b, owner);
      const headers = { authorization: `Bearer ${owner.token}` };
      const base = `${h.url}/peers/environment-box/`;

      // The first chunk arrives while the box still holds the rest back.
      const slow = yield* send(`${base}api/test/slow`, { headers });
      const chunks = yield* Queue.unbounded<string>();
      yield* slow.stream.pipe(
        Stream.decodeText,
        Stream.runForEach((chunk) => Queue.offer(chunks, chunk)),
        Effect.forkScoped,
      );
      expect(yield* Queue.take(chunks)).toBe("first");
      yield* Deferred.succeed(b.release, undefined);
      expect(yield* Queue.take(chunks)).toBe("rest");

      const large = yield* send(`${base}api/test/large`, { headers }).pipe(
        Effect.flatMap((response) => response.arrayBuffer),
      );
      expect(large.byteLength).toBe(LARGE_CHUNK.length * LARGE_CHUNKS);
      const bytes = new Uint8Array(large);
      expect(bytes[LARGE_CHUNK.length * 100 + 300]).toBe(LARGE_CHUNK[300]);

      const upload = new Uint8Array(8 * 1024 * 1024).fill(7);
      const uploaded = yield* send(`${base}api/test/upload`, {
        method: "POST",
        headers,
        body: upload,
      }).pipe(Effect.flatMap(jsonOf));
      expect(uploaded).toEqual({ bytes: upload.length });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.live("answers a linked environment that does not answer as out of reach", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveBox();
      const h = yield* makeHub;
      const owner = yield* h.auth.issueSession({ scopes: AuthStandardClientScopes });
      yield* linkAndForward(h, b, owner);
      // Its address is looked up again, as once the hub's last lookup has aged out.
      yield* h.forward.forgetAddress(box.environmentId);
      yield* Ref.set(b.asleep, true);

      const answer = yield* send(`${h.url}/peers/environment-box/api/test/echo`, {
        headers: { authorization: `Bearer ${owner.token}` },
      });
      const response = { status: answer.status, body: yield* jsonOf(answer) };
      expect(response).toMatchObject({ status: 503, body: { error: "unreachable" } });
      expect(
        yield* h.forward.pairClient(
          { environmentId: box.environmentId },
          { sessionId: owner.sessionId, scopes: AuthStandardClientScopes },
        ),
      ).toMatchObject({ type: "unsupported", reason: "unreachable" });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

it.live("asks for a new code once the linked environment ends the forward's session", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* serveBox();
      const h = yield* makeHub;
      const owner = yield* h.auth.issueSession({ scopes: AuthStandardClientScopes });
      yield* linkAndForward(h, b, owner);
      const echoUrl = `${h.url}/peers/environment-box/api/test/whoami`;
      const headers = { authorization: `Bearer ${owner.token}` };
      expect(yield* statusOf(echoUrl, headers)).toBe(200);

      // The box's owner revokes its sessions in the box's Connections.
      for (const session of yield* b.auth.listSessions()) {
        yield* b.auth.revokeSession(session.sessionId);
      }

      const refused = yield* send(echoUrl, { headers });
      // Not a sign in failure here: the client's own session is fine.
      expect({ status: refused.status, body: yield* jsonOf(refused) }).toMatchObject({
        status: 502,
        body: { error: "forward_session_refused" },
      });
      expect(
        yield* h.forward.pairClient(
          { environmentId: box.environmentId },
          { sessionId: owner.sessionId, scopes: AuthStandardClientScopes },
        ),
      ).toMatchObject({ type: "unsupported", reason: "needs_code" });
    }),
  ).pipe(Effect.provide(NodeHttpServer.layerTest)),
);

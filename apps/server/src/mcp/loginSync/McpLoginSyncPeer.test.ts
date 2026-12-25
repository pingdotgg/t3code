import * as NodeUtil from "node:util";

import * as NodeHttpServer from "@effect/platform-node/NodeHttpServer";
import type { AuthMcpClientAccess } from "@t3tools/contracts/auth";
import type { ExecutionEnvironmentDescriptor } from "@t3tools/contracts/environment";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import { expect, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as References from "effect/References";
import * as SqlClient from "effect/sql/SqlClient";
import * as Toolkit from "effect/ai/Toolkit";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpBody from "effect/http/HttpBody";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";

import * as PeerLinks from "../../peer/PeerLinks.ts";
import {
  descriptorOf,
  layerLinkingEnvironment,
  linkTo,
  servePeer,
  type ServedPeer,
} from "../../peer/PeerLinks.testkit.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as McpHttpServer from "../McpHttpServer.ts";
import * as McpToolAccess from "../McpToolAccess.ts";
import * as McpLoginSyncHttp from "./http.ts";
import * as McpLoginSync from "./McpLoginSync.ts";
import * as Crypto from "./McpLoginSyncCrypto.ts";
import * as McpLoginSyncPeer from "./McpLoginSyncPeer.ts";
import * as McpLoginSyncStore from "./McpLoginSyncStore.ts";

const laptop = descriptorOf("environment-laptop", "Laptop");
const box = descriptorOf("environment-box", "Box");

const NoTools = Toolkit.make();

class LoginSyncApi extends HttpApi.make("environment").add(
  EnvironmentHttpApi.groups.peerLoginSync,
) {}

const UPSTREAM_TOKEN = "upstream-access-token-never-leaves-in-the-clear";
const SERVER_KEY = "cloudflare-server-key";
const syncKey = new Uint8Array(32).fill(7);
const aad = new TextEncoder().encode(SERVER_KEY);

const grant = (version: number, revoked = false) => ({
  serverKey: SERVER_KEY,
  version,
  sealed: Crypto.seal(
    syncKey,
    new TextEncoder().encode(JSON.stringify({ version, accessToken: UPSTREAM_TOKEN })),
    aad,
  ),
  revoked,
});

/** Keeps what arrives sealed, so these tests see the transport alone. */
const layerHoldSealed = Layer.effect(
  McpLoginSync.McpLoginSync,
  Effect.map(McpLoginSyncStore.McpLoginSyncStore, (store) => ({
    receive: store.save,
    offer: store.load,
    answerKey: () => Effect.succeed({ claim: null, wrappedKey: null, held: [] }),
    publish: () => Effect.void,
    pull: () => Effect.void,
    sync: Effect.void,
    drain: Effect.void,
    signOutEverywhere: () => Effect.void,
    signOutHelper: () => Effect.void,
    status: () =>
      Effect.succeed({ shareLogin: true, lastUpdatedBy: undefined, splitFrom: undefined }),
  })),
);

/** One environment: its own links and sealed grants, and the routes it serves its peers. */
const makeEnvironment = Effect.fnUntraced(function* (
  descriptor: ExecutionEnvironmentDescriptor,
  settings = ServerSettings.layerTest(),
) {
  const local = yield* Layer.build(
    Layer.fresh(
      Layer.merge(McpLoginSyncPeer.layer, layerHoldSealed).pipe(
        Layer.provideMerge(McpLoginSyncStore.layer),
        Layer.provideMerge(layerLinkingEnvironment(descriptor, undefined, undefined, settings)),
        Layer.provide(FetchHttpClient.layer),
      ),
    ),
  );
  // Every login-sync request it receives, with the body as sent.
  const received = yield* Ref.make<ReadonlyArray<{ method: string; body: string }>>([]);
  const layerRecordRequests = HttpRouter.middleware(
    (httpEffect) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        if (request.url.startsWith("/api/peer-link/login-sync")) {
          const body = yield* request.text.pipe(Effect.orElseSucceed(() => ""));
          yield* Ref.update(received, (seen) => [...seen, { method: request.method, body }]);
        }
        return yield* httpEffect;
      }),
    { global: true },
  );
  const server = yield* Layer.build(Layer.fresh(NodeHttpServer.layerTest));
  const served = yield* servePeer(
    descriptor,
    McpHttpServer.toolkitRegistration(NoTools, McpToolAccess.toLayer(NoTools, {})),
    Layer.mergeAll(
      HttpApiBuilder.layer(LoginSyncApi).pipe(
        Layer.provide(McpLoginSyncHttp.layer),
        Layer.provide(Layer.succeedContext(local)),
      ),
      layerRecordRequests,
    ),
  ).pipe(Effect.provideContext(server));
  return {
    served,
    received,
    sql: Context.get(local, SqlClient.SqlClient),
    links: Context.get(local, PeerLinks.PeerLinks),
    peer: Context.get(local, McpLoginSyncPeer.McpLoginSyncPeer),
    store: Context.get(local, McpLoginSyncStore.McpLoginSyncStore),
  };
});

type Environment = Effect.Success<ReturnType<typeof makeEnvironment>>;

const linkBoth = (
  a: Environment,
  b: Environment,
  there: AuthMcpClientAccess = "full-access",
  back: AuthMcpClientAccess = "full-access",
) => linkTo(a.links, b.served, there).pipe(Effect.andThen(linkTo(b.links, a.served, back)));

/** A request made by hand, as anything holding `bearer` could. */
const ask = (
  target: ServedPeer,
  route: "push" | "pull" | "revoke" | "wrap-key",
  bearer: string | undefined,
  headers: Record<string, string> = { "x-t3-environment-id": laptop.environmentId },
) => {
  const url = `${target.url}/api/peer-link/login-sync`;
  const sealed = grant(9);
  const request =
    route === "pull"
      ? HttpClientRequest.get(`${url}/grant?serverKey=${SERVER_KEY}`)
      : route === "wrap-key"
        ? HttpClientRequest.get(`${url}/wrap-key`)
        : HttpClientRequest.post(`${url}/${route === "push" ? "grant" : "revoke"}`).pipe(
            HttpClientRequest.setBody(
              HttpBody.text(
                JSON.stringify({
                  serverKey: sealed.serverKey,
                  version: sealed.version,
                  ciphertext: Buffer.from(sealed.sealed).toString("base64"),
                }),
                "application/json",
              ),
            ),
          );
  return HttpClient.execute(
    request.pipe(
      HttpClientRequest.setHeaders({
        ...(bearer === undefined ? {} : { authorization: `Bearer ${bearer}` }),
        ...headers,
      }),
    ),
  ).pipe(
    Effect.flatMap((response) =>
      response.text.pipe(Effect.map((body) => ({ status: response.status, body }))),
    ),
    Effect.provide(FetchHttpClient.layer),
  );
};

/** The grant bodies `target` has been sent. */
const bodiesSentTo = (target: Environment) =>
  Ref.get(target.received).pipe(
    Effect.map((requests) => requests.flatMap(({ body }) => (body === "" ? [] : [body]))),
  );

/** Ends the sessions linked environments hold on `target`, as its Connections would. */
const revokeLinkedSessions = (target: Environment) =>
  target.served.linkedSessions.pipe(
    Effect.flatMap(
      Effect.forEach((session) => target.served.auth.revokeSession(session.sessionId)),
    ),
  );

const bearerOf = (from: Environment, to: ExecutionEnvironmentDescriptor) =>
  from.links.resolve(to.environmentId).pipe(Effect.map((resolved) => resolved.token));

/** Runs `test` and fails it if anything logged, at any level, holds one of the secrets it returns. */
const withoutLoggingSecrets = <E, R>(test: Effect.Effect<ReadonlyArray<string>, E, R>) =>
  Effect.gen(function* () {
    const logs: Array<string> = [];
    const secrets = yield* test.pipe(
      Effect.provide(
        Logger.layer(
          [
            Logger.make(({ message, cause }) =>
              logs.push(`${NodeUtil.inspect(message, { depth: null })}\n${Cause.pretty(cause)}`),
            ),
          ],
          { mergeWithExisting: false },
        ),
      ),
      Effect.provideService(References.MinimumLogLevel, "All"),
    );
    for (const secret of [UPSTREAM_TOKEN, ...secrets]) {
      expect(logs.join("\n")).not.toContain(secret);
    }
  });

it.effect("two-way full-access links carry sealed grants, and the newest one stays", () =>
  withoutLoggingSecrets(
    Effect.gen(function* () {
      const a = yield* makeEnvironment(laptop);
      const b = yield* makeEnvironment(box);
      yield* linkBoth(a, b);
      const held = { ...grant(2), updatedByEnvironmentId: laptop.environmentId };

      expect(yield* a.peer.push(box.environmentId, held)).toBe("stored");
      expect(yield* b.store.load(SERVER_KEY)).toEqual(Option.some(held));
      // An older upload never overwrites a newer grant.
      expect(yield* a.peer.push(box.environmentId, grant(1))).toBe("stale");
      expect(yield* a.peer.pull(box.environmentId, SERVER_KEY)).toEqual(Option.some(held));
      expect(yield* a.peer.pull(box.environmentId, "another-server")).toEqual(Option.none());

      const tombstone = grant(3, true);
      expect(yield* a.peer.push(box.environmentId, tombstone)).toBe("stored");
      expect(yield* b.store.load(SERVER_KEY)).toEqual(
        Option.some({ ...tombstone, updatedByEnvironmentId: laptop.environmentId }),
      );

      // The key a peer hands out is the public half of one whose private half stays with it.
      const publicKey = Option.getOrThrow(yield* a.peer.wrapKey(box.environmentId));
      const { privateKey } = yield* b.store.wrapKeyPair;
      expect(Crypto.unwrapKey(privateKey, Crypto.wrapKey(publicKey, syncKey))).toEqual(syncKey);
      expect(yield* a.peer.wrapKey(box.environmentId)).toEqual(Option.some(publicKey));

      const answered = yield* ask(b.served, "pull", yield* bearerOf(a, box));
      expect(answered.status).toBe(200);
      expect(answered.body).not.toContain(UPSTREAM_TOKEN);
      return [yield* bearerOf(a, box), yield* bearerOf(b, laptop)];
    }).pipe(Effect.scoped),
  ),
);

it.effect("a link that is not full access in both directions transfers nothing", () =>
  withoutLoggingSecrets(
    Effect.gen(function* () {
      const a = yield* makeEnvironment(laptop);
      const b = yield* makeEnvironment(box);
      const own = { ...grant(1), updatedByEnvironmentId: box.environmentId };
      yield* b.store.save(own);

      /** Every route refuses `bearer`, and no answer carries the grant or a token. */
      const refusesAll = Effect.fnUntraced(function* (bearer: string) {
        for (const route of ["push", "pull", "revoke", "wrap-key"] as const) {
          const answered = yield* ask(b.served, route, bearer);
          expect([route, answered.status]).toEqual([route, 403]);
          expect(answered.body).not.toContain(Buffer.from(own.sealed).toString("base64"));
          expect(answered.body).not.toContain(UPSTREAM_TOKEN);
          expect(answered.body).not.toContain(bearer);
        }
      });
      /** The peer refuses the link, so a grant or tombstone is never sent to it. */
      const expectRefused = Effect.gen(function* () {
        const sentBefore = yield* bodiesSentTo(b);
        expect(yield* a.peer.push(box.environmentId, grant(2))).toBe("skipped");
        expect(yield* a.peer.push(box.environmentId, grant(2, true))).toBe("skipped");
        expect(yield* bodiesSentTo(b)).toEqual(sentBefore);
        for (const call of [
          Effect.asVoid(a.peer.pull(box.environmentId, SERVER_KEY)),
          Effect.asVoid(a.peer.wrapKey(box.environmentId)),
        ]) {
          expect(yield* Effect.flip(call)).toMatchObject({ reason: "refused" });
        }
      });

      // This side's link is read-only: nothing is sent, not even the bearer.
      yield* linkBoth(a, b, "read-only", "full-access");
      const readOnly = yield* bearerOf(a, box);
      const sent = yield* Ref.get(b.served.bearers);
      expect(yield* a.peer.push(box.environmentId, grant(2))).toBe("skipped");
      expect(yield* a.peer.pull(box.environmentId, SERVER_KEY)).toEqual(Option.none());
      expect(yield* a.peer.wrapKey(box.environmentId)).toEqual(Option.none());
      expect(yield* Ref.get(b.served.bearers)).toEqual(sent);
      yield* refusesAll(readOnly);

      // One way: the other side never linked back.
      yield* b.links.unlink(laptop.environmentId);
      yield* linkTo(a.links, b.served, "full-access");
      yield* expectRefused;
      yield* refusesAll(yield* bearerOf(a, box));

      // It linked back, but with less than full access.
      yield* linkTo(b.links, a.served, "auto");
      yield* expectRefused;

      expect(yield* b.store.load(SERVER_KEY)).toEqual(Option.some(own));
      return [readOnly, yield* bearerOf(a, box)];
    }).pipe(Effect.scoped),
  ),
);

it.effect("only a peer link's own session is admitted, never a browser's request", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const a = yield* makeEnvironment(laptop);
      const b = yield* makeEnvironment(box);
      yield* linkBoth(a, b);
      const linkToken = yield* bearerOf(a, box);

      // A full-access outside agent is not a linked environment.
      const agent = yield* b.served.auth.issueMcpClientSession({
        label: "Agent",
        access: "full-access",
        peerLink: false,
        client: { deviceType: "bot" },
      });
      expect((yield* ask(b.served, "push", agent.token)).status).toBe(403);
      expect((yield* ask(b.served, "pull", undefined)).status).toBe(401);
      expect(
        (yield* ask(b.served, "push", linkToken, {
          "x-t3-environment-id": laptop.environmentId,
          origin: "https://example.com",
        })).status,
      ).toBe(403);
      // Without saying who it is, there is no link back to check.
      expect((yield* ask(b.served, "push", linkToken, {})).status).toBe(403);
      expect(yield* b.store.load(SERVER_KEY)).toEqual(Option.none());

      expect((yield* ask(b.served, "push", linkToken)).status).toBe(200);
      expect(Option.isSome(yield* b.store.load(SERVER_KEY))).toBe(true);
    }),
  ),
);

it.effect("a managed policy without the MCP gateway or full access switches this sync off", () =>
  Effect.forEach(
    [{ mcpGateway: false }, { maxRuntimeMode: "approval-required" as const }],
    (limits) =>
      Effect.gen(function* () {
        const a = yield* makeEnvironment(laptop);
        const b = yield* makeEnvironment(
          box,
          ServerSettings.layerTest({}, { organization: "Acme", lockedSettings: [], limits }),
        );
        yield* linkBoth(a, b);

        // Neither sent to it, nor sent from it.
        expect(yield* a.peer.push(box.environmentId, grant(1))).toBe("skipped");
        expect(yield* bodiesSentTo(b)).toEqual([]);
        expect(yield* b.store.load(SERVER_KEY)).toEqual(Option.none());
        expect(yield* b.peer.push(laptop.environmentId, grant(1))).toBe("skipped");
        expect(yield* a.store.load(SERVER_KEY)).toEqual(Option.none());
      }).pipe(Effect.scoped),
    { discard: true },
  ),
);

it.effect("a link back that was revoked no longer counts, though its row remains", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const a = yield* makeEnvironment(laptop);
      const b = yield* makeEnvironment(box);
      yield* linkBoth(a, b);
      expect(yield* a.peer.push(box.environmentId, grant(1))).toBe("stored");
      const sentBefore = yield* bodiesSentTo(b);

      // The laptop cuts the box off; the box still holds its row for the laptop.
      yield* revokeLinkedSessions(a);
      expect(Option.isSome(yield* b.links.get(laptop.environmentId))).toBe(true);

      expect(yield* a.peer.push(box.environmentId, grant(2))).toBe("skipped");
      expect(yield* bodiesSentTo(b)).toEqual(sentBefore);
      const linkToken = yield* bearerOf(a, box);
      for (const route of ["push", "pull", "revoke", "wrap-key"] as const) {
        expect([route, (yield* ask(b.served, route, linkToken)).status]).toEqual([route, 403]);
      }
      expect(Option.getOrThrow(yield* b.store.load(SERVER_KEY)).version).toBe(1);
    }),
  ),
);

it.effect("after the peer revokes this side's link session, no grant is sent to it", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const a = yield* makeEnvironment(laptop);
      const b = yield* makeEnvironment(box);
      yield* linkBoth(a, b);
      yield* revokeLinkedSessions(b);

      expect(yield* a.peer.push(box.environmentId, grant(1))).toBe("skipped");
      expect(yield* bodiesSentTo(b)).toEqual([]);
      expect(yield* b.store.load(SERVER_KEY)).toEqual(Option.none());
    }),
  ),
);

it.effect("an older grant never replaces a newer one whose metadata write was lost", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const b = yield* makeEnvironment(box);
      const held = (version: number) => ({
        ...grant(version),
        updatedByEnvironmentId: laptop.environmentId,
      });
      const newest = held(3);
      yield* b.store.save(held(1));
      yield* b.store.save(newest);

      // As when the secret was written and the row then failed.
      yield* b.sql`UPDATE mcp_login_sync_grants SET version = 1`;
      expect(yield* b.store.save(held(2))).toBe("stale");
      expect(yield* b.store.load(SERVER_KEY)).toEqual(Option.some(newest));

      // Also when it was the first write for this server.
      yield* b.sql`DELETE FROM mcp_login_sync_grants`;
      expect(yield* b.store.save(held(2))).toBe("stale");
      expect(yield* b.store.load(SERVER_KEY)).toEqual(Option.some(newest));
    }),
  ),
);

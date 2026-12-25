// oxlint-disable effecttsgo/node-builtin-import -- the fake OAuth server is a plain node:http server the client reaches over a real socket
import * as NodeHttp from "node:http";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import type { ResolvedMcpServer } from "@t3tools/contracts/agentTools";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";
import * as FetchHttpClient from "effect/http/FetchHttpClient";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as McpClientOAuth from "./McpClientOAuth.ts";

interface TokenRequest {
  readonly grant: string;
  readonly basic: boolean;
  readonly secretInBody: boolean;
}

/**
 * An OAuth MCP server that registers clients itself; its first token expires in a minute.
 * Options point its resource at another authorization server or change what its metadata says.
 */
const oauthServer = (
  options: {
    readonly tokenEndpointBase?: string;
    readonly authorizationServer?: string;
    readonly issuer?: string;
    readonly basicOnly?: boolean;
    readonly tokenError?: string;
    /** Where the metadata lives: the usual well-knowns, only under an issuer's path (OpenID
     * Connect), or only in the challenge to an unauthenticated request. */
    readonly discovery?: "standard" | "oidc-appended" | "challenge";
    /** Metadata past the size T3 reads. */
    readonly oversizedMetadata?: boolean;
  } = {},
) =>
  Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<{
          readonly base: string;
          readonly url: string;
          readonly grants: Array<string>;
          readonly tokenRequests: Array<TokenRequest>;
          /** The refresh token the next sign-in gets. */
          signInRefreshToken: string;
          /** What the next refresh answers; a normal grant when unset. */
          refresh: { readonly status: number; readonly body: unknown } | undefined;
          /** A refresh with a set answer says it arrived, and sends it once released. */
          held: { readonly arrived: () => void; readonly release: Promise<void> } | undefined;
          readonly close: () => void;
        }>((resolve) => {
          const discovery = options.discovery ?? "standard";
          const grants: Array<string> = [];
          const tokenRequests: Array<TokenRequest> = [];
          const server = NodeHttp.createServer((request, response) => {
            let body = "";
            request.on("data", (chunk) => (body += chunk));
            request.on("end", () => {
              const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
              const json = (status: number, value: unknown) => {
                response.writeHead(status, { "content-type": "application/json" });
                response.end(JSON.stringify(value));
              };
              const path = (request.url ?? "").split("?")[0] ?? "";
              const issuer =
                options.issuer ?? (discovery === "oidc-appended" ? `${base}/tenant` : base);
              const resourceDocument = {
                resource: `${base}/mcp`,
                authorization_servers: [options.authorizationServer ?? issuer],
              };
              if (path.startsWith("/.well-known/oauth-protected-resource")) {
                return discovery === "challenge" ? json(404, {}) : json(200, resourceDocument);
              }
              if (discovery === "challenge" && path === "/prm") return json(200, resourceDocument);
              if (discovery === "challenge" && path === "/mcp" && request.method === "GET") {
                response.writeHead(401, {
                  "www-authenticate": `Bearer resource_metadata="${base}/prm"`,
                });
                return response.end();
              }
              const metadataPath =
                discovery === "oidc-appended"
                  ? "/tenant/.well-known/openid-configuration"
                  : "/.well-known/oauth-authorization-server";
              if (path === metadataPath) {
                if (options.oversizedMetadata) {
                  response.writeHead(200, { "content-type": "application/json" });
                  return response.end(JSON.stringify({ issuer, padding: "x".repeat(1024 * 1024) }));
                }
                return json(200, {
                  issuer,
                  authorization_endpoint: `${base}/authorize`,
                  token_endpoint: `${options.tokenEndpointBase ?? base}/token`,
                  registration_endpoint: `${options.tokenEndpointBase ?? base}/register`,
                  ...(options.basicOnly
                    ? { token_endpoint_auth_methods_supported: ["client_secret_basic"] }
                    : {}),
                });
              }
              if (path === "/register") return json(201, { client_id: "registered" });
              if (path === "/token") {
                const form = new URLSearchParams(body);
                grants.push(form.get("grant_type") ?? "");
                tokenRequests.push({
                  grant: form.get("grant_type") ?? "",
                  basic: (request.headers.authorization ?? "").startsWith("Basic "),
                  secretInBody: form.has("client_secret"),
                });
                if (options.tokenError !== undefined) {
                  return json(400, { error: options.tokenError });
                }
                const refresh = mock.refresh;
                if (form.get("grant_type") === "refresh_token" && refresh !== undefined) {
                  const answer = () => json(refresh.status, refresh.body);
                  if (mock.held === undefined) return answer();
                  mock.held.arrived();
                  return void mock.held.release.then(answer);
                }
                return form.get("grant_type") === "refresh_token"
                  ? json(200, { access_token: "second", expires_in: 3600 })
                  : json(200, {
                      access_token: "first",
                      expires_in: 60,
                      refresh_token: mock.signInRefreshToken,
                    });
              }
              return json(404, {});
            });
          });
          const mock = {
            base: "",
            url: "",
            grants,
            tokenRequests,
            signInRefreshToken: "r",
            refresh: undefined as { readonly status: number; readonly body: unknown } | undefined,
            held: undefined as
              | { readonly arrived: () => void; readonly release: Promise<void> }
              | undefined,
            close: () => server.close(),
          };
          server.listen(0, "127.0.0.1", () => {
            mock.base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
            mock.url = `${mock.base}/mcp`;
            resolve(mock);
          });
        }),
    ),
    (server) => Effect.sync(server.close),
  );

/** Approves at the mock and returns the address the browser would land on. */
const approve = (authorizationUrl: string) => {
  const approved = new URL(authorizationUrl);
  const callback = new URL(approved.searchParams.get("redirect_uri")!);
  callback.searchParams.set("code", "c");
  callback.searchParams.set("state", approved.searchParams.get("state")!);
  return callback;
};

const layer = McpClientOAuth.layer.pipe(
  Layer.provideMerge(ServerSecretStore.layer),
  Layer.provideMerge(ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-oauth-test-" })),
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer, FetchHttpClient.layer)),
);

it.effect("signs a server in, hands sessions its token and refreshes it before it expires", () =>
  Effect.gen(function* () {
    const mock = yield* oauthServer();
    const oauth = yield* McpClientOAuth.McpClientOAuth;
    const server: ResolvedMcpServer = {
      name: "logs",
      transport: { type: "http", url: mock.url, headers: [] },
    };
    assert.strictEqual(yield* oauth.status(server), "signedOut");

    const { authorizationUrl } = yield* oauth.start(server);
    const approved = new URL(authorizationUrl);
    assert.strictEqual(approved.searchParams.get("client_id"), "registered");
    const callback = new URL(approved.searchParams.get("redirect_uri")!);
    callback.searchParams.set("code", "c");
    callback.searchParams.set("state", approved.searchParams.get("state")!);
    // A pasted address from another sign-in, or another page with this state, is refused.
    const stale = yield* Effect.flip(oauth.complete(server, `${callback.origin}/?code=c&state=x`));
    assert.include(stale.detail, "isn't from this sign-in");
    const elsewhere = new URL(callback);
    elsewhere.pathname = "/elsewhere";
    const misrouted = yield* Effect.flip(oauth.complete(server, elsewhere.toString()));
    assert.include(misrouted.detail, "isn't from this sign-in");
    yield* oauth.complete(server, callback.toString());
    assert.strictEqual(yield* oauth.status(server), "signedIn");

    // The first token is inside the refresh margin, so reading it refreshes it once.
    assert.strictEqual(yield* oauth.accessToken(server), "second");
    assert.strictEqual(yield* oauth.accessToken(server), "second");
    assert.deepStrictEqual(mock.grants, ["authorization_code", "refresh_token"]);
    // A moved server needs its own sign-in: the token is bound to the URL it was granted for.
    const moved: ResolvedMcpServer = {
      ...server,
      transport: { type: "http", url: `${mock.url}/elsewhere`, headers: [] },
    };
    assert.isUndefined(yield* oauth.accessToken(moved));
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("refuses a sign-in whose token endpoint is plain HTTP off this machine", () =>
  Effect.gen(function* () {
    const mock = yield* oauthServer({ tokenEndpointBase: "http://attacker.example" });
    const oauth = yield* McpClientOAuth.McpClientOAuth;
    const server: ResolvedMcpServer = {
      name: "leaky",
      transport: { type: "http", url: mock.url, headers: [] },
    };
    const error = yield* Effect.flip(oauth.start(server));
    assert.include(error.detail, "doesn't offer an OAuth sign-in");
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("sends a configured client secret only to the sign-in server settings trust", () =>
  Effect.gen(function* () {
    const elsewhere = yield* oauthServer();
    const mock = yield* oauthServer({ authorizationServer: elsewhere.base });
    const oauth = yield* McpClientOAuth.McpClientOAuth;
    const confidential = (issuer?: string): ResolvedMcpServer => ({
      name: "mail",
      transport: {
        type: "http",
        url: mock.url,
        headers: [],
        oauth: {
          clientId: "mine",
          clientSecret: { value: "client-secret", sensitive: true },
          ...(issuer === undefined ? {} : { issuer }),
        },
      },
    });
    // The resource names a sign-in server on another origin, which settings never pinned.
    const refused = yield* Effect.flip(oauth.start(confidential()));
    assert.include(refused.detail, "to a server it doesn't trust");
    assert.include(
      (yield* Effect.flip(oauth.start(confidential("https://accounts.example")))).detail,
      "to a server it doesn't trust",
    );

    // Pinned, it signs in there; repinning retires the grant before its secret goes anywhere.
    const pinned = confidential(elsewhere.base);
    yield* oauth.complete(
      pinned,
      approve((yield* oauth.start(pinned)).authorizationUrl).toString(),
    );
    assert.deepStrictEqual(elsewhere.grants, ["authorization_code"]);
    assert.isUndefined(yield* oauth.accessToken(confidential("https://accounts.example")));
    assert.isUndefined(yield* oauth.accessToken(confidential()));
    assert.deepStrictEqual(elsewhere.grants, ["authorization_code"]);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("ignores metadata that names another issuer", () =>
  Effect.gen(function* () {
    const mock = yield* oauthServer({ issuer: "https://issuer.example" });
    const oauth = yield* McpClientOAuth.McpClientOAuth;
    const server: ResolvedMcpServer = {
      name: "spoofed",
      transport: { type: "http", url: mock.url, headers: [] },
    };
    assert.strictEqual(yield* oauth.status(server), "noSignIn");
    assert.deepStrictEqual(mock.grants, []);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("refreshes a Basic-only client with Basic, and a new client ID needs a new sign-in", () =>
  Effect.gen(function* () {
    const mock = yield* oauthServer({ basicOnly: true });
    const oauth = yield* McpClientOAuth.McpClientOAuth;
    const server = (clientId: string): ResolvedMcpServer => ({
      name: "basic",
      transport: {
        type: "http",
        url: mock.url,
        headers: [],
        oauth: { clientId, clientSecret: { value: "client-secret", sensitive: true } },
      },
    });
    const current = server("mine");
    yield* oauth.complete(
      current,
      approve((yield* oauth.start(current)).authorizationUrl).toString(),
    );
    assert.strictEqual(yield* oauth.accessToken(current), "second");
    assert.deepStrictEqual(mock.tokenRequests, [
      { grant: "authorization_code", basic: true, secretInBody: false },
      { grant: "refresh_token", basic: true, secretInBody: false },
    ]);
    assert.isUndefined(yield* oauth.accessToken(server("someone-else")));
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("shows only standard OAuth error codes from a token endpoint", () =>
  Effect.gen(function* () {
    const mock = yield* oauthServer({ tokenError: "see https://upstream.example/?token=abc" });
    const oauth = yield* McpClientOAuth.McpClientOAuth;
    const server: ResolvedMcpServer = {
      name: "noisy",
      transport: { type: "http", url: mock.url, headers: [] },
    };
    const callback = approve((yield* oauth.start(server)).authorizationUrl);
    const error = yield* Effect.flip(oauth.complete(server, callback.toString()));
    assert.notInclude(error.detail, "upstream.example");
    assert.include(error.detail, "didn't accept the sign-in");
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("refuses a token endpoint off the trusted issuer's origin unless settings pin it", () =>
  Effect.gen(function* () {
    const elsewhere = yield* oauthServer();
    const mock = yield* oauthServer({ tokenEndpointBase: elsewhere.base });
    const oauth = yield* McpClientOAuth.McpClientOAuth;
    const server = (tokenEndpoint?: string): ResolvedMcpServer => ({
      name: "split",
      transport: {
        type: "http",
        url: mock.url,
        headers: [],
        oauth: {
          clientId: "mine",
          clientSecret: { value: "client-secret", sensitive: true },
          ...(tokenEndpoint === undefined ? {} : { tokenEndpoint }),
        },
      },
    });
    // The issuer is the server's own, but its metadata sends the token exchange elsewhere.
    const refused = yield* Effect.flip(oauth.start(server()));
    assert.isTrue(refused.untrusted);
    const pinned = server(`${elsewhere.base}/token`);
    yield* oauth.complete(
      pinned,
      approve((yield* oauth.start(pinned)).authorizationUrl).toString(),
    );
    assert.deepStrictEqual(elsewhere.grants, ["authorization_code"]);
    // A pin matches only that exact address.
    const slashed = server(`${elsewhere.base}/token/`);
    assert.isTrue((yield* Effect.flip(oauth.start(slashed))).untrusted);
    // Unpinned again, the grant is retired before a refresh could send the secret there.
    assert.isUndefined(yield* oauth.accessToken(server()));
    assert.deepStrictEqual(elsewhere.grants, ["authorization_code"]);
    assert.deepStrictEqual(mock.grants, []);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("signs a registered client in where the issuer's metadata puts its endpoints", () =>
  Effect.gen(function* () {
    // As PlanetScale does: registration and tokens on another host than the issuer.
    const elsewhere = yield* oauthServer();
    const mock = yield* oauthServer({ tokenEndpointBase: elsewhere.base });
    const server: ResolvedMcpServer = {
      name: "split",
      transport: { type: "http", url: mock.url, headers: [] },
    };
    const oauth = yield* signedIn(server);
    // The first token is near expiry, so it's refreshed, also at the issuer's token endpoint.
    assert.strictEqual(yield* oauth.accessToken(server), "second");
    assert.deepStrictEqual(elsewhere.grants, ["authorization_code", "refresh_token"]);
    assert.deepStrictEqual(mock.grants, []);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

const signedIn = Effect.fn("signedIn")(function* (server: ResolvedMcpServer) {
  const oauth = yield* McpClientOAuth.McpClientOAuth;
  yield* oauth.complete(server, approve((yield* oauth.start(server)).authorizationUrl).toString());
  return oauth;
});

it.effect("keeps a grant through a token-endpoint outage, and forgets one the issuer refuses", () =>
  Effect.gen(function* () {
    const mock = yield* oauthServer();
    const server: ResolvedMcpServer = {
      name: "flaky",
      transport: { type: "http", url: mock.url, headers: [] },
    };
    const oauth = yield* signedIn(server);

    // The upstream refused "first" and the token endpoint is down: no token now, grant kept.
    mock.refresh = { status: 503, body: {} };
    assert.isUndefined(yield* oauth.accessToken(server, "first"));
    assert.isTrue(yield* oauth.holdsToken(server));

    // Back up, and answering without `expires_in`: the new token carries no old expiry.
    mock.refresh = { status: 200, body: { access_token: "third" } };
    assert.strictEqual(yield* oauth.accessToken(server, "first"), "third");
    assert.strictEqual(yield* oauth.accessToken(server), "third");

    // A refused client is a settings problem: the grant stays for when it's fixed.
    mock.refresh = { status: 401, body: { error: "invalid_client" } };
    assert.isUndefined(yield* oauth.accessToken(server, "third"));
    assert.isTrue(yield* oauth.holdsToken(server));

    // The issuer says the grant is gone for good: it is forgotten.
    mock.refresh = { status: 400, body: { error: "invalid_grant" } };
    assert.isUndefined(yield* oauth.accessToken(server, "third"));
    assert.isFalse(yield* oauth.holdsToken(server));
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("carries a sign-in over export and import, reporting only grants it saved itself", () =>
  Effect.gen(function* () {
    const mock = yield* oauthServer();
    const server: ResolvedMcpServer = {
      name: "shared",
      transport: { type: "http", url: mock.url, headers: [] },
    };
    const oauth = yield* McpClientOAuth.McpClientOAuth;
    const changed = yield* Queue.unbounded<string>();
    yield* oauth.onGrantChanged((changedServer) => Queue.offer(changed, changedServer.name));
    yield* signedIn(server);
    assert.strictEqual(yield* Queue.take(changed), "shared");

    const grant = (yield* oauth.exportGrant(server))!;
    assert.strictEqual(grant.accessToken, "first");
    yield* oauth.signOut(server);
    assert.isUndefined(yield* oauth.exportGrant(server));

    // Another address, or a client these settings don't name, is refused.
    const moved: ResolvedMcpServer = {
      ...server,
      transport: { type: "http", url: `${mock.url}/elsewhere`, headers: [] },
    };
    yield* Effect.flip(oauth.importGrant(moved, grant));
    assert.isFalse(yield* oauth.holdsToken(moved));
    yield* oauth.importGrant(server, grant);
    assert.isTrue(yield* oauth.holdsToken(server));
    yield* Effect.flip(
      oauth.importGrant(server, { ...grant, accessToken: "foreign", configuredClient: true }),
    );
    assert.strictEqual((yield* oauth.exportGrant(server))?.accessToken, "first");
    assert.strictEqual(yield* Queue.size(changed), 0);

    // The imported grant is refreshed ahead of its expiry, and that save is reported.
    mock.refresh = { status: 200, body: { access_token: "second", expires_in: 3600 } };
    yield* TestClock.adjust("1 minute");
    assert.strictEqual(yield* Queue.take(changed), "shared");
    assert.strictEqual((yield* oauth.exportGrant(server))?.accessToken, "second");
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("tells its hook before it forgets a sign-in that can't be refreshed", () =>
  Effect.gen(function* () {
    const mock = yield* oauthServer();
    const server: ResolvedMcpServer = {
      name: "short",
      transport: { type: "http", url: mock.url, headers: [] },
    };
    const oauth = yield* signedIn(server);
    const { refreshToken: _none, ...grant } = (yield* oauth.exportGrant(server))!;
    const told: Array<boolean> = [];
    yield* oauth.onGrantLapse((lapsed) =>
      Effect.gen(function* () {
        told.push(yield* oauth.storesGrant(lapsed));
        // Takes the refresh lock, so this would never return if the hook ran inside it.
        yield* oauth.importGrant(lapsed, grant).pipe(Effect.orDie);
      }),
    );

    yield* oauth.importGrant(server, grant);
    assert.strictEqual(yield* oauth.accessToken(server), "first");
    assert.deepStrictEqual(told, []);
    // The server refuses it while it should still work.
    assert.isUndefined(yield* oauth.accessToken(server, "first"));
    assert.deepStrictEqual(told, [true]);
    assert.isFalse(yield* oauth.storesGrant(server));

    yield* oauth.importGrant(server, grant);
    yield* TestClock.adjust("2 minutes");
    assert.isUndefined(yield* oauth.accessToken(server));
    assert.deepStrictEqual(told, [true, true]);
    assert.isFalse(yield* oauth.storesGrant(server));

    // Nothing is left to lapse.
    assert.isUndefined(yield* oauth.accessToken(server));
    assert.deepStrictEqual(told, [true, true]);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect.each([
  { ends: "expired", hook: "fails" },
  { ends: "refused by its server", hook: "crashes" },
  { ends: "refused a refresh", hook: "fails" },
  { ends: "refused a refresh after a recovery", hook: "crashes" },
])("keeps a sign-in $ends while its hook $hook, and forgets it after", ({ ends, hook }) =>
  Effect.gen(function* () {
    const mock = yield* oauthServer();
    const server: ResolvedMcpServer = {
      name: "kept",
      transport: { type: "http", url: mock.url, headers: [] },
    };
    const oauth = yield* signedIn(server);
    const { refreshToken, ...grant } = (yield* oauth.exportGrant(server))!;
    const refreshes = ends.startsWith("refused a refresh");
    yield* oauth.importGrant(server, refreshes ? { ...grant, refreshToken: refreshToken! } : grant);
    mock.refresh = { status: 400, body: { error: "invalid_grant" } };
    if (ends.endsWith("recovery")) yield* oauth.setRecoverGrant(() => Effect.void);
    let works = false;
    const told: Array<boolean> = [];
    yield* oauth.onGrantLapse(() =>
      works
        ? Effect.void
        : hook === "fails"
          ? Effect.fail(new McpClientOAuth.McpClientOAuthError({ server: "kept", detail: "Full." }))
          : Effect.die("broken"),
    );
    // Told all the same: one hook's failure isn't the others'.
    yield* oauth.onGrantLapse(() => Effect.sync(() => void told.push(works)));

    if (ends === "expired") yield* TestClock.adjust("2 minutes");
    const ask = oauth.accessToken(server, ends === "expired" ? undefined : "first");
    assert.isUndefined(yield* ask);
    assert.isTrue(yield* oauth.storesGrant(server));
    works = true;
    assert.isUndefined(yield* ask);
    assert.isFalse(yield* oauth.storesGrant(server));
    assert.deepStrictEqual(told, [false, true]);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("finds a stored sign-in that its server's client no longer fits", () =>
  Effect.gen(function* () {
    const mock = yield* oauthServer();
    const server = (name: string, oauth?: { readonly clientId: string }): ResolvedMcpServer => ({
      name,
      transport: { type: "http", url: mock.url, headers: [], ...(oauth && { oauth }) },
    });
    const oauth = yield* signedIn(server("changed"));
    const changed = server("changed", { clientId: "mine" });
    assert.isUndefined(yield* oauth.exportGrant(changed));
    assert.isTrue(yield* oauth.storesGrant(changed));
    assert.isFalse(yield* oauth.storesGrant(server("other")));
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("takes a newer grant when the issuer refuses this one, and signs out without one", () =>
  Effect.gen(function* () {
    const mock = yield* oauthServer();
    const server: ResolvedMcpServer = {
      name: "raced",
      transport: { type: "http", url: mock.url, headers: [] },
    };
    const oauth = yield* signedIn(server);
    const held = (yield* oauth.exportGrant(server))!;
    const invalidGrant = { status: 400, body: { error: "invalid_grant" } };

    // Another environment rotated first; its grant arrives on the first recovery only.
    let recoveries = 0;
    yield* oauth.setRecoverGrant((refusedServer) =>
      Effect.gen(function* () {
        recoveries += 1;
        if (recoveries > 1) return;
        mock.refresh = { status: 200, body: { access_token: "third", expires_in: 3600 } };
        yield* oauth
          .importGrant(refusedServer, {
            ...held,
            accessToken: "peer",
            refreshToken: "r2",
            expiresAt: 0,
          })
          .pipe(Effect.orDie);
      }),
    );
    mock.refresh = invalidGrant;
    assert.strictEqual(yield* oauth.accessToken(server), "third");
    assert.strictEqual((yield* oauth.exportGrant(server))?.refreshToken, "r2");
    assert.strictEqual(recoveries, 1);

    mock.refresh = invalidGrant;
    assert.isUndefined(yield* oauth.accessToken(server, "third"));
    assert.isFalse(yield* oauth.holdsToken(server));
    assert.strictEqual(recoveries, 2);
    // A recovery that finds nothing doesn't make the same call send the refused token again.
    assert.deepStrictEqual(mock.grants, [
      "authorization_code",
      "refresh_token",
      "refresh_token",
      "refresh_token",
    ]);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("does not restore a login signed out while its recovery ran", () =>
  Effect.gen(function* () {
    const mock = yield* oauthServer();
    const server: ResolvedMcpServer = {
      name: "leaving",
      transport: { type: "http", url: mock.url, headers: [] },
    };
    const oauth = yield* signedIn(server);
    const held = (yield* oauth.exportGrant(server))!;
    const recovering = yield* Deferred.make<void>();
    const signedOut = yield* Deferred.make<void>();
    const imported = yield* Deferred.make<string>();
    yield* oauth.setRecoverGrant((refusedServer) =>
      Deferred.succeed(recovering, undefined).pipe(
        Effect.andThen(Deferred.await(signedOut)),
        Effect.andThen(
          oauth.importGrant(refusedServer, {
            ...held,
            accessToken: "peer",
            refreshToken: "r2",
            expiresAt: 3_600_000,
          }),
        ),
        Effect.match({ onSuccess: () => "imported", onFailure: (error) => error._tag }),
        Effect.flatMap((outcome) => Deferred.succeed(imported, outcome)),
        Effect.asVoid,
      ),
    );
    mock.refresh = { status: 400, body: { error: "invalid_grant" } };
    const request = yield* oauth.accessToken(server).pipe(Effect.forkChild);
    yield* Deferred.await(recovering);
    yield* oauth.signOut(server);
    yield* Deferred.succeed(signedOut, undefined);

    assert.strictEqual(yield* Deferred.await(imported), "McpClientOAuthError");
    assert.isUndefined(yield* Fiber.join(request));
    assert.isFalse(yield* oauth.holdsToken(server));
    // Only that recovery is stale: an import asked for after the sign-out still lands.
    yield* oauth.importGrant(server, held);
    assert.isTrue(yield* oauth.holdsToken(server));
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("takes back an imported grant, unless another one replaced it", () =>
  Effect.gen(function* () {
    const mock = yield* oauthServer();
    const server: ResolvedMcpServer = {
      name: "undone",
      transport: { type: "http", url: mock.url, headers: [] },
    };
    const oauth = yield* signedIn(server);
    const signOuts: string[] = [];
    yield* oauth.onSignOut(({ name }) => Effect.sync(() => void signOuts.push(name)));
    const imported = { ...(yield* oauth.exportGrant(server))!, expiresAt: 3_600_000 };
    yield* oauth.importGrant(server, imported);

    assert.isFalse(yield* oauth.discardGrant(server, { ...imported, refreshToken: "older" }));
    assert.isTrue(yield* oauth.holdsToken(server));
    assert.isTrue(yield* oauth.discardGrant(server, imported));
    assert.isFalse(yield* oauth.holdsToken(server));
    assert.deepStrictEqual(signOuts, []);

    // Nothing refreshes it afterwards: the login it was copied from still uses that token.
    yield* TestClock.adjust("2 hours");
    assert.deepStrictEqual(mock.grants, ["authorization_code"]);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("recovers a refused grant once for every caller waiting on it", () =>
  Effect.gen(function* () {
    const mock = yield* oauthServer();
    const server: ResolvedMcpServer = {
      name: "crowded",
      transport: { type: "http", url: mock.url, headers: [] },
    };
    const oauth = yield* signedIn(server);
    const held = (yield* oauth.exportGrant(server))!;
    const recovering = yield* Deferred.make<void>();
    const found = yield* Deferred.make<void>();
    let recoveries = 0;
    yield* oauth.setRecoverGrant((refusedServer) =>
      Effect.sync(() => (recoveries += 1)).pipe(
        Effect.andThen(Deferred.succeed(recovering, undefined)),
        Effect.andThen(Deferred.await(found)),
        Effect.andThen(
          oauth.importGrant(refusedServer, {
            ...held,
            accessToken: "peer",
            refreshToken: "r2",
            expiresAt: 3_600_000,
          }),
        ),
        Effect.orDie,
      ),
    );
    mock.refresh = { status: 400, body: { error: "invalid_grant" } };
    const callers = yield* Effect.forEach([1, 2, 3, 4, 5], () =>
      oauth.accessToken(server, "first").pipe(Effect.forkChild({ startImmediately: true })),
    );
    yield* Deferred.await(recovering);
    // Queues on the server's lock behind the callers, so each has now seen the refused grant.
    yield* oauth.importGrant(server, held);
    assert.isTrue(yield* oauth.holdsToken(server));
    yield* Deferred.succeed(found, undefined);
    assert.deepStrictEqual(yield* Effect.forEach(callers, Fiber.join), Array(5).fill("peer"));
    assert.strictEqual(recoveries, 1);
    assert.deepStrictEqual(mock.grants, ["authorization_code", "refresh_token"]);

    // Callers share a recovery that finds nothing, too, however quickly it ends.
    yield* oauth.setRecoverGrant(() => Effect.sync(() => void (recoveries += 1)));
    const signedOut = yield* Effect.forEach(
      [1, 2, 3, 4, 5],
      () => oauth.accessToken(server, "peer"),
      { concurrency: "unbounded" },
    );
    assert.deepStrictEqual(signedOut, Array(5).fill(undefined));
    assert.strictEqual(recoveries, 2);
    assert.strictEqual(mock.grants.length, 3);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("keeps or forgets as usual when recovery crashes or never answers", () =>
  Effect.gen(function* () {
    const mock = yield* oauthServer();
    const server: ResolvedMcpServer = {
      name: "stuck",
      transport: { type: "http", url: mock.url, headers: [] },
    };
    const oauth = yield* signedIn(server);
    mock.refresh = { status: 400, body: { error: "invalid_grant" } };

    // The first token still works, so it is kept.
    yield* oauth.setRecoverGrant(() => Effect.die("peer answered nonsense"));
    assert.strictEqual(yield* oauth.accessToken(server), "first");

    const recovering = yield* Deferred.make<void>();
    yield* oauth.setRecoverGrant(() =>
      Deferred.succeed(recovering, undefined).pipe(Effect.andThen(Effect.never)),
    );
    const request = yield* oauth.accessToken(server, "first").pipe(Effect.forkChild);
    yield* Deferred.await(recovering);
    yield* TestClock.adjust("30 seconds");
    assert.isUndefined(yield* Fiber.join(request));
    assert.isFalse(yield* oauth.holdsToken(server));
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("keeps a sign-in made while recovery ran", () =>
  Effect.gen(function* () {
    const mock = yield* oauthServer();
    const server: ResolvedMcpServer = {
      name: "returning",
      transport: { type: "http", url: mock.url, headers: [] },
    };
    const oauth = yield* signedIn(server);
    const held = (yield* oauth.exportGrant(server))!;
    const recovering = yield* Deferred.make<void>();
    const signedInAgain = yield* Deferred.make<void>();
    const imported = yield* Deferred.make<string>();
    yield* oauth.setRecoverGrant((refusedServer) =>
      Deferred.succeed(recovering, undefined).pipe(
        Effect.andThen(Deferred.await(signedInAgain)),
        Effect.andThen(
          oauth.importGrant(refusedServer, { ...held, accessToken: "peer", refreshToken: "r2" }),
        ),
        Effect.match({ onSuccess: () => "imported", onFailure: (error) => error._tag }),
        Effect.flatMap((outcome) => Deferred.succeed(imported, outcome)),
        Effect.asVoid,
      ),
    );
    mock.refresh = { status: 400, body: { error: "invalid_grant" } };
    const request = yield* oauth.accessToken(server).pipe(Effect.forkChild);
    yield* Deferred.await(recovering);
    mock.signInRefreshToken = "r-again";
    yield* signedIn(server);
    mock.refresh = { status: 200, body: { access_token: "renewed", expires_in: 3600 } };
    yield* Deferred.succeed(signedInAgain, undefined);

    assert.strictEqual(yield* Deferred.await(imported), "McpClientOAuthError");
    assert.strictEqual(yield* Fiber.join(request), "renewed");
    assert.strictEqual((yield* oauth.exportGrant(server))?.refreshToken, "r-again");
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("does not carry a recovery's sign-out counts into the refreshes it schedules", () =>
  Effect.gen(function* () {
    const mock = yield* oauthServer();
    const named = (name: string): ResolvedMcpServer => ({
      name,
      transport: { type: "http", url: mock.url, headers: [] },
    });
    const oauth = yield* signedIn(named("recovered"));
    yield* signedIn(named("other"));
    const held = (yield* oauth.exportGrant(named("recovered")))!;
    const other = (yield* oauth.exportGrant(named("other")))!;
    yield* oauth.setRecoverGrant((refusedServer) =>
      oauth
        .importGrant(refusedServer, {
          ...held,
          accessToken: "peer",
          refreshToken: "r2",
          expiresAt: 3_600_000,
        })
        .pipe(Effect.orDie),
    );
    mock.refresh = { status: 400, body: { error: "invalid_grant" } };
    assert.strictEqual(yield* oauth.accessToken(named("recovered"), "first"), "peer");
    yield* oauth.signOut(named("other"));

    // Much later, the refresh that recovery scheduled leads to an unrelated import.
    const imported = yield* Deferred.make<string>();
    yield* oauth.onGrantChanged(() =>
      oauth.importGrant(named("other"), other).pipe(
        Effect.match({ onSuccess: () => "imported", onFailure: (error) => error.detail }),
        Effect.flatMap((outcome) => Deferred.succeed(imported, outcome)),
        Effect.asVoid,
      ),
    );
    mock.refresh = { status: 200, body: { access_token: "later", expires_in: 3600 } };
    // An imported grant is refreshed a minute after its owner would, five minutes before it ends.
    yield* TestClock.adjust("56 minutes");
    assert.strictEqual(yield* Deferred.await(imported), "imported");
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("lets a background refresh's recovery finish after it imports", () =>
  Effect.gen(function* () {
    const mock = yield* oauthServer();
    const server: ResolvedMcpServer = {
      name: "asleep",
      transport: { type: "http", url: mock.url, headers: [] },
    };
    const oauth = yield* signedIn(server);
    const held = (yield* oauth.exportGrant(server))!;
    const recovered = yield* Deferred.make<void>();
    // Importing reschedules the background refresh that is running this recovery.
    yield* oauth.setRecoverGrant((refusedServer) =>
      oauth
        .importGrant(refusedServer, {
          ...held,
          accessToken: "peer",
          refreshToken: "r2",
          expiresAt: 3_600_000,
        })
        .pipe(Effect.orDie, Effect.andThen(Deferred.succeed(recovered, undefined))),
    );
    mock.refresh = { status: 400, body: { error: "invalid_grant" } };
    yield* TestClock.adjust("1 minute");
    yield* Deferred.await(recovered);
    assert.strictEqual(yield* oauth.accessToken(server), "peer");
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("keeps a rotated grant when the request that started its refresh is cancelled", () =>
  Effect.gen(function* () {
    const mock = yield* oauthServer();
    const server: ResolvedMcpServer = {
      name: "rotating",
      transport: { type: "http", url: mock.url, headers: [] },
    };
    const oauth = yield* signedIn(server);

    // The issuer retires "r" as it answers, and the caller stops before that answer lands.
    const arrived = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    mock.refresh = {
      status: 200,
      body: { access_token: "second", refresh_token: "r2", expires_in: 3600 },
    };
    mock.held = { arrived: arrived.resolve, release: release.promise };
    const request = yield* oauth.accessToken(server).pipe(Effect.forkChild);
    yield* Effect.promise(() => arrived.promise);
    const waiting = yield* oauth.accessToken(server).pipe(Effect.forkChild);
    const cancelling = yield* Fiber.interrupt(request).pipe(
      Effect.forkChild({ startImmediately: true }),
    );
    mock.held = undefined;
    mock.refresh = { status: 400, body: { error: "invalid_grant" } };
    release.resolve();
    yield* Fiber.join(cancelling);

    // The refresh finished and saved: a caller waiting behind it never presents "r" again.
    assert.strictEqual(yield* Fiber.join(waiting), "second");
    assert.strictEqual(yield* oauth.accessToken(server), "second");
    assert.deepStrictEqual(mock.grants, ["authorization_code", "refresh_token"]);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("refreshes an idle sign-in ahead of its expiry", () =>
  Effect.gen(function* () {
    const mock = yield* oauthServer();
    const server: ResolvedMcpServer = {
      name: "idle",
      transport: { type: "http", url: mock.url, headers: [] },
    };
    /** Resolves once the next refresh reaches the token endpoint, with no caller asking. */
    const nextRefresh = (accessToken: string) => {
      const arrived = Promise.withResolvers<void>();
      mock.refresh = { status: 200, body: { access_token: accessToken, expires_in: 3600 } };
      mock.held = { arrived: arrived.resolve, release: Promise.resolve() };
      return Effect.promise(() => arrived.promise);
    };
    const oauth = yield* signedIn(server);

    // The first token is already inside the margin: refreshed after the minimum wait.
    const second = nextRefresh("second");
    yield* TestClock.adjust("1 minute");
    yield* second;
    assert.strictEqual(yield* oauth.accessToken(server), "second");

    // Its replacement lasts an hour, so the next refresh comes five minutes before it ends.
    const third = nextRefresh("third");
    yield* TestClock.adjust("55 minutes");
    yield* third;
    assert.strictEqual(yield* oauth.accessToken(server), "third");
    assert.deepStrictEqual(mock.grants, ["authorization_code", "refresh_token", "refresh_token"]);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("keeps one grant per server address, even when two share a name", () =>
  Effect.gen(function* () {
    const first = yield* oauthServer();
    const second = yield* oauthServer();
    const named = (url: string): ResolvedMcpServer => ({
      name: "notes",
      transport: { type: "http", url, headers: [] },
    });
    const oauth = yield* signedIn(named(first.url));
    yield* signedIn(named(second.url));
    assert.isTrue(yield* oauth.holdsToken(named(first.url)));
    assert.isTrue(yield* oauth.holdsToken(named(second.url)));
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("finds metadata under an issuer's path and in a sign-in challenge", () =>
  Effect.gen(function* () {
    for (const discovery of ["oidc-appended", "challenge"] as const) {
      const mock = yield* oauthServer({ discovery });
      const oauth = yield* McpClientOAuth.McpClientOAuth;
      const server: ResolvedMcpServer = {
        name: `found-${discovery}`,
        transport: { type: "http", url: mock.url, headers: [] },
      };
      assert.strictEqual(yield* oauth.status(server), "signedOut", discovery);
    }
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect(
  "distinguishes an untrusted MCP certificate from a failed connection and an HTTP 405",
  () =>
    Effect.gen(function* () {
      const oauth = yield* McpClientOAuth.McpClientOAuth;
      const server: ResolvedMcpServer = {
        name: "private",
        transport: {
          type: "http",
          url: "https://private.example/mcp",
          headers: [{ name: "Authorization", value: "secret", sensitive: true }],
        },
      };
      const check = (code?: string) =>
        oauth.status(server).pipe(
          Effect.provideService(FetchHttpClient.Fetch, async (_, init) => {
            if (init?.method === "HEAD" && code !== undefined) {
              throw new TypeError("fetch failed", {
                cause: Object.assign(new Error("private details"), { code }),
              });
            }
            return new Response(null, { status: 405 });
          }),
        );
      assert.strictEqual(yield* check("UNABLE_TO_GET_ISSUER_CERT_LOCALLY"), "untrustedCertificate");
      assert.strictEqual(yield* check("ECONNREFUSED"), "unreachable");
      assert.strictEqual(yield* check(), "noSignIn");
    }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("reads no metadata past its size limit", () =>
  Effect.gen(function* () {
    const mock = yield* oauthServer({ oversizedMetadata: true });
    const oauth = yield* McpClientOAuth.McpClientOAuth;
    const server: ResolvedMcpServer = {
      name: "huge",
      transport: { type: "http", url: mock.url, headers: [] },
    };
    assert.strictEqual(yield* oauth.status(server), "noSignIn");
    // Nothing listening is told apart from a server without a sign-in.
    mock.close();
    assert.strictEqual(yield* oauth.status(server), "unreachable");
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

it.effect("authenticates a confidential client with Basic when the server lists no method", () =>
  Effect.gen(function* () {
    const mock = yield* oauthServer();
    const server: ResolvedMcpServer = {
      name: "default-basic",
      transport: {
        type: "http",
        url: mock.url,
        headers: [],
        oauth: { clientId: "mine", clientSecret: { value: "client-secret", sensitive: true } },
      },
    };
    yield* signedIn(server);
    assert.deepStrictEqual(mock.tokenRequests, [
      { grant: "authorization_code", basic: true, secretInBody: false },
    ]);
  }).pipe(Effect.scoped, Effect.provide(layer)),
);

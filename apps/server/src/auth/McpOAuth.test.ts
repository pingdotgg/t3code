import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthStandardClientScopes,
  MCP_PEER_LINK_SOFTWARE_ID,
  type AuthCreatePairingCredentialInput,
} from "@t3tools/contracts/auth";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { EnvironmentHttpApi } from "@t3tools/contracts/environmentHttp";
import { expect, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Etag from "effect/http/Etag";
import * as HttpPlatform from "effect/http/HttpPlatform";
import * as HttpRouter from "effect/http/HttpRouter";
import * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as HttpApi from "effect/http-api/HttpApi";
import * as HttpApiBuilder from "effect/http-api/HttpApiBuilder";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import { makeDpopKey } from "./dpop.testkit.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as ServerHttp from "../http.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as Sqlite from "../persistence/Sqlite.ts";
import * as EnvironmentAuth from "./EnvironmentAuth.ts";
import * as McpOAuth from "./McpOAuth.ts";
import * as McpOAuthHttp from "./mcpOAuthHttp.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";
import * as AuthHttp from "./http.ts";
import * as McpHttpServer from "../mcp/McpHttpServer.ts";
import * as McpInvocationContext from "../mcp/McpInvocationContext.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";

class AuthTestApi extends HttpApi.make("environment")
  .add(EnvironmentHttpApi.groups.auth)
  .add(EnvironmentHttpApi.groups.mcpOAuth) {}

const layerConfig = ServerConfig.layerTest(process.cwd(), { prefix: "t3-mcp-oauth-test-" });
const layerEnvironmentAuth = EnvironmentAuth.layer.pipe(
  Layer.provide(ManagedPolicy.layerTest()),
  Layer.provide(Sqlite.layerMemory),
  Layer.provideMerge(ServerSecretStore.layer),
  Layer.provideMerge(ServerEnvironment.layerIdentity),
  Layer.provide(layerConfig),
);
const notLinked: McpOAuthHttp.McpOAuthCloudLinkState = {
  linked: false,
};

const makeLayerRoutes = (
  capture: (auth: EnvironmentAuth.EnvironmentAuth["Service"]) => void,
  linkState: McpOAuthHttp.McpOAuthCloudLinkState,
) =>
  Layer.mergeAll(
    Layer.effectDiscard(
      EnvironmentAuth.EnvironmentAuth.pipe(Effect.tap((auth) => Effect.sync(() => capture(auth)))),
    ),
    HttpApiBuilder.layer(AuthTestApi).pipe(
      Layer.provide(AuthHttp.layer),
      Layer.provide(
        McpOAuthHttp.layerWithLinkState(() => Effect.succeed(linkState)).pipe(
          Layer.provide(McpOAuth.layer),
          Layer.provide(ServerSettings.layerTest()),
        ),
      ),
      Layer.provide(AuthHttp.layerAuthenticatedAuth),
      Layer.provide(ServerHttp.layerApiBodyLimit),
    ),
  ).pipe(
    Layer.provideMerge(layerEnvironmentAuth),
    Layer.provide(layerConfig),
    Layer.provideMerge(
      HttpPlatform.layer.pipe(
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        Layer.provideMerge(Etag.layerWeak),
      ),
    ),
  );

const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const ORIGIN = "https://box.example.ts.net";
const REDIRECT = "http://localhost/callback";
const verifier = "a".repeat(43) + "-verifier-for-tests";
const challenge = "DeB41nTVkPwpbbYecrnqtVq7VXLezustdHAK4SWt13c";

const at = (path: string, init?: RequestInit) =>
  new Request(`http://127.0.0.1${path}`, {
    ...init,
    headers: { host: "box.example.ts.net", "x-forwarded-proto": "https", ...init?.headers },
  });
const form = (body: Record<string, string>) => ({
  method: "POST",
  headers: { "content-type": "application/x-www-form-urlencoded" },
  body: new URLSearchParams(body).toString(),
});

type Handler = (request: Request) => Effect.Effect<Response>;

const withRoutes = <A, E>(
  use: (handler: Handler, auth: EnvironmentAuth.EnvironmentAuth["Service"]) => Effect.Effect<A, E>,
  linkState = notLinked,
) =>
  Effect.gen(function* () {
    const clock = yield* Clock.Clock;
    let routerAuth: EnvironmentAuth.EnvironmentAuth["Service"] | undefined;
    const layerRoutes = makeLayerRoutes((auth) => {
      routerAuth = auth;
    }, linkState).pipe(Layer.provideMerge(Layer.succeed(Clock.Clock, clock)));
    return yield* Effect.acquireUseRelease(
      Effect.sync(() => HttpRouter.toWebHandler(layerRoutes, { disableLogger: true })),
      (web) =>
        Effect.gen(function* () {
          const handler: Handler = (request) => Effect.promise(() => web.handler(request));
          yield* handler(at("/.well-known/oauth-authorization-server"));
          return yield* use(handler, routerAuth!);
        }),
      (web) => Effect.promise(() => web.dispose()),
    );
  });

const json = <A>(response: Response) => Effect.promise(() => response.json() as Promise<A>);

/** `credential` is a browser cookie, `Bearer <token>`, or the headers of a DPoP request. */
const postJson = (path: string, body: unknown, credential?: string | Record<string, string>) =>
  at(path, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(credential === undefined
        ? {}
        : typeof credential !== "string"
          ? credential
          : credential.startsWith("Bearer ")
            ? { authorization: credential }
            : { cookie: credential }),
    },
    body: encodeJson(body),
  });

const decide = (
  handler: Handler,
  authorization: Record<string, string>,
  decision: Record<string, string>,
  cookie?: string | Record<string, string>,
) =>
  handler(postJson("/oauth/mcp/decision", { authorization, decision }, cookie)).pipe(
    Effect.flatMap((response) =>
      json<{ redirectTo?: string; message?: string }>(response).pipe(
        Effect.map((payload) => ({ status: response.status, ...payload })),
      ),
    ),
  );

const register = (handler: Handler, redirect = REDIRECT) =>
  handler(
    at("/oauth/mcp/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: encodeJson({
        client_name: "Claude Code",
        redirect_uris: [redirect],
        grant_types: ["authorization_code", "refresh_token"],
        token_endpoint_auth_method: "none",
      }),
    }),
  );

const registeredClientId = (handler: Handler) =>
  register(handler).pipe(
    Effect.flatMap((response) => json<{ client_id: string }>(response)),
    Effect.map((body) => body.client_id),
  );

const authorizeParams = (clientId: string, redirect = "http://localhost:51234/callback") => ({
  response_type: "code",
  client_id: clientId,
  redirect_uri: redirect,
  code_challenge: challenge,
  code_challenge_method: "S256",
  state: "state-1",
  resource: `${ORIGIN}/mcp`,
});

it.effect("derives discovery metadata from the origin the client reached", () =>
  withRoutes((handler) =>
    Effect.gen(function* () {
      const resource = yield* handler(at("/.well-known/oauth-protected-resource/mcp"));
      expect(yield* json<unknown>(resource)).toMatchObject({
        resource: `${ORIGIN}/mcp`,
        authorization_servers: [ORIGIN],
      });
      const server = yield* json<unknown>(
        yield* handler(at("/.well-known/oauth-authorization-server")),
      );
      expect(server).toMatchObject({
        issuer: ORIGIN,
        authorization_endpoint: `${ORIGIN}/oauth/mcp/authorize`,
        token_endpoint: `${ORIGIN}/oauth/mcp/token`,
        registration_endpoint: `${ORIGIN}/oauth/mcp/register`,
        revocation_endpoint: `${ORIGIN}/oauth/mcp/revoke`,
        code_challenge_methods_supported: ["S256"],
        grant_types_supported: ["authorization_code", "refresh_token"],
      });
    }),
  ),
);

it.effect("answers 413 to a body over the API limit", () =>
  withRoutes((handler) =>
    Effect.gen(function* () {
      const body = "x".repeat(ServerHttp.API_MAX_BODY_BYTES + 1);
      for (const [path, contentType] of [
        ["/api/auth/browser-session", "application/json"],
        ["/oauth/token", "application/x-www-form-urlencoded"],
        ["/oauth/mcp/register", "application/json"],
      ]) {
        const init = { method: "POST", headers: { "content-type": contentType! } };
        expect((yield* handler(at(path!, { ...init, body }))).status, path).toBe(413);
        // A chunked body declares no length, so the reader itself has to stop.
        const chunked = new Blob([body]).stream();
        const streamed = at(path!, { ...init, body: chunked, duplex: "half" } as RequestInit);
        expect((yield* handler(streamed)).status, `${path} chunked`).toBe(413);
      }
    }),
  ),
);

it.effect("registers loopback and https clients and never redirects for an unverified client", () =>
  withRoutes((handler) =>
    Effect.gen(function* () {
      for (const refused of [
        "http://bot.example/callback",
        "https://user:pass@bot.example/callback",
        "https://bot.example/callback#",
        "http://localhost/callback#",
        "javascript:alert(1)",
      ]) {
        const response = yield* register(handler, refused);
        expect(response.status).toBe(400);
        expect(yield* json<unknown>(response)).toMatchObject({ error: "invalid_redirect_uri" });
      }
      // JSON escaping can inflate the signed client_id past what an authorize URL can carry.
      const oversized = yield* handler(
        at("/oauth/mcp/register", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: encodeJson({
            redirect_uris: Array.from(
              { length: 10 },
              (_, index) => `https://bot.example/${index}/${'"'.repeat(480)}`,
            ),
          }),
        }),
      );
      expect(oversized.status).toBe(400);
      const fiveLongCallbacks = yield* handler(
        at("/oauth/mcp/register", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: encodeJson({
            client_name: "A".repeat(100),
            redirect_uris: Array.from(
              { length: 5 },
              (_, index) => `https://a.co/${index}/${"界".repeat(497)}`,
            ),
          }),
        }),
      );
      expect(fiveLongCallbacks.status).toBe(201);

      for (const malformed of [
        { client_name: 42, redirect_uris: [REDIRECT] },
        { redirect_uris: REDIRECT },
      ]) {
        const response = yield* handler(postJson("/oauth/mcp/register", malformed));
        expect(response.status).toBe(400);
        expect(response.headers.get("content-type")).toMatch(/^application\/json/);
        expect(yield* json<{ error: string }>(response)).toMatchObject({
          error: expect.stringMatching(/^invalid_(client_metadata|redirect_uri)$/),
        });
      }

      const registered = yield* register(handler);
      expect(registered.status).toBe(201);
      const { client_id: clientId } = (yield* json<unknown>(registered)) as { client_id: string };

      const forged = yield* handler(
        at(
          `/oauth/mcp/authorize?${new URLSearchParams(authorizeParams(`${clientId.split(".")[0]}.forged`))}`,
        ),
      );
      expect(forged.status).toBe(400);
      expect(forged.headers.get("location")).toBeNull();

      const unregistered = yield* handler(
        at(
          `/oauth/mcp/authorize?${new URLSearchParams(
            authorizeParams(clientId, "http://localhost:51234/elsewhere"),
          )}`,
        ),
      );
      expect(unregistered.status).toBe(400);
      expect(unregistered.headers.get("location")).toBeNull();

      for (const resource of [`${ORIGIN}/mcp#section`, `${ORIGIN}/mcp#`]) {
        const wrongTarget = yield* handler(
          at(
            `/oauth/mcp/authorize?${new URLSearchParams({ ...authorizeParams(clientId), resource })}`,
          ),
        );
        expect(wrongTarget.status).toBe(302);
        const location = new URL(wrongTarget.headers.get("location")!, ORIGIN);
        expect(location.searchParams.get("error"), resource).toBe("invalid_target");
      }

      const query = new URLSearchParams(authorizeParams(clientId)).toString();
      const handoff = yield* handler(at(`/oauth/mcp/authorize?${query}`));
      expect(handoff.status).toBe(302);
      expect(handoff.headers.get("location")).toBe(`/connect-agent?${query}`);
      const details = yield* handler(
        postJson("/oauth/mcp/approval", authorizeParams(clientId)),
      ).pipe(Effect.flatMap(json<Record<string, unknown>>));
      expect(details).toEqual({
        clientName: "Claude Code",
        redirectHost: "localhost:51234",
        environmentHost: "box.example.ts.net",
      });

      const forgedDetails = yield* handler(
        postJson("/oauth/mcp/approval", authorizeParams(`${clientId.split(".")[0]}.forged`)),
      );
      expect(forgedDetails.status).toBe(400);
      expect(yield* json<Record<string, unknown>>(forgedDetails)).not.toHaveProperty("redirectTo");
    }),
  ),
);

it.effect("signs in with a pairing code and issues a token only /mcp accepts", () =>
  withRoutes((handler, auth) =>
    Effect.gen(function* () {
      const clientId = yield* registeredClientId(handler);
      const pairing = yield* auth.issuePairingCredential();
      const params = authorizeParams(clientId);

      const wrongCode = yield* decide(handler, params, {
        _tag: "pairing-code",
        access: "auto",
        code: "nope",
      });
      expect(wrongCode.status).toBe(400);
      expect(wrongCode.message).toContain("unknown, expired, or already used");

      const approved = yield* decide(handler, params, {
        _tag: "pairing-code",
        access: "auto",
        code: pairing.credential,
      });
      expect(approved.status).toBe(200);
      const callback = new URL(approved.redirectTo!);
      expect(callback.origin).toBe("http://localhost:51234");
      expect(callback.searchParams.get("state")).toBe("state-1");
      expect(callback.searchParams.get("iss")).toBe(ORIGIN);
      const code = callback.searchParams.get("code")!;

      const exchange = (codeVerifier: string) =>
        handler(
          at(
            "/oauth/mcp/token",
            form({
              grant_type: "authorization_code",
              code,
              redirect_uri: params.redirect_uri,
              client_id: clientId,
              code_verifier: codeVerifier,
              resource: `${ORIGIN}/mcp`,
            }),
          ),
        );
      const tokenResponse = yield* exchange(verifier);
      expect(tokenResponse.status).toBe(200);
      const token = (yield* json<unknown>(tokenResponse)) as {
        access_token: string;
        scope: string;
      };
      expect(token.scope).toBe("orchestration:read orchestration:operate");

      expect((yield* exchange(verifier)).status).toBe(400);

      for (const scheme of ["Bearer", "bearer", "bEaReR"]) {
        const client = yield* auth.authenticateMcpClient(
          HttpServerRequest.fromWeb(
            at("/mcp", { headers: { authorization: `${scheme} ${token.access_token}` } }),
          ),
        );
        expect(client).toMatchObject({ label: "Claude Code", access: "auto" });
      }

      const session = yield* handler(
        at("/api/auth/session", { headers: { authorization: `Bearer ${token.access_token}` } }),
      );
      expect(yield* json<unknown>(session)).toMatchObject({ authenticated: false });
      const ticket = yield* handler(
        at("/api/auth/websocket-ticket", {
          method: "POST",
          headers: { authorization: `Bearer ${token.access_token}` },
        }),
      );
      expect(ticket.status).toBe(401);

      // Revocation ends only an MCP client's own session; any other token is answered alike and kept.
      const owner = yield* auth.exchangeBootstrapCredentialForAccessToken(
        (yield* auth.issuePairingCredential()).credential,
        undefined,
        { deviceType: "desktop" },
      );
      const bearer = (token: string) =>
        HttpServerRequest.fromWeb(at("/api", { headers: { authorization: `Bearer ${token}` } }));
      for (const other of ["not-a-token", owner.access_token]) {
        expect((yield* handler(at("/oauth/mcp/revoke", form({ token: other })))).status).toBe(200);
      }
      yield* auth.authenticateHttpRequest(bearer(owner.access_token));
      const revoked = yield* handler(at("/oauth/mcp/revoke", form({ token: token.access_token })));
      expect(revoked.status).toBe(200);
      yield* auth.authenticateMcpClient(bearer(token.access_token)).pipe(Effect.flip);
    }),
  ),
);

it.effect(
  "rotates refresh tokens on one approved session and expires inactive or revoked grants",
  () =>
    withRoutes((handler, auth) =>
      Effect.gen(function* () {
        const clientId = yield* registeredClientId(handler);
        const params = authorizeParams(clientId);
        const exchange = (fields: Record<string, string>) =>
          handler(at("/oauth/mcp/token", form({ client_id: clientId, ...fields })));
        const start = Effect.gen(function* () {
          const pairing = yield* auth.issuePairingCredential();
          const approved = yield* decide(handler, params, {
            _tag: "pairing-code",
            code: pairing.credential,
            access: "approval-required",
          });
          const response = yield* exchange({
            grant_type: "authorization_code",
            redirect_uri: params.redirect_uri,
            code: new URL(approved.redirectTo!).searchParams.get("code")!,
            code_verifier: verifier,
          });
          expect(response.status).toBe(200);
          return yield* json<{ access_token: string; refresh_token: string; expires_in: number }>(
            response,
          );
        });
        const refresh = (token: string, extra: Record<string, string> = {}) =>
          exchange({ grant_type: "refresh_token", refresh_token: token, ...extra });
        const authenticate = (token: string) =>
          auth.authenticateMcpClient(
            HttpServerRequest.fromWeb(
              at("/mcp", { headers: { authorization: `Bearer ${token}` } }),
            ),
          );
        const first = yield* start;
        expect(first.expires_in).toBe(3600);
        const original = yield* authenticate(first.access_token);
        expect(original.access).toBe("approval-required");
        yield* authenticate(first.refresh_token).pipe(Effect.flip);
        yield* TestClock.adjust("20 days");
        yield* authenticate(first.access_token).pipe(Effect.flip);
        const other = yield* registeredClientId(handler);
        expect((yield* refresh(first.refresh_token, { client_id: other })).status).toBe(400);
        expect(
          (yield* refresh(first.refresh_token, { resource: "https://elsewhere.example/mcp" }))
            .status,
        ).toBe(400);
        expect((yield* refresh(first.refresh_token, { scope: "settings:write" })).status).toBe(400);
        const rotated = yield* refresh(first.refresh_token);
        expect(rotated.status).toBe(200);
        const second = yield* json<{ access_token: string; refresh_token: string }>(rotated);
        expect(second.refresh_token).not.toBe(first.refresh_token);
        expect(yield* authenticate(second.access_token)).toEqual({
          ...original,
          accessTokenExpiresAt: expect.objectContaining({
            epochMilliseconds: (yield* Clock.currentTimeMillis) + 3_600_000,
          }),
        });
        yield* TestClock.adjust("20 days");
        const next = yield* refresh(second.refresh_token);
        expect(next.status).toBe(200);
        const third = yield* json<{ access_token: string; refresh_token: string }>(next);
        expect((yield* refresh(second.refresh_token)).status).toBe(400);
        yield* authenticate(third.access_token).pipe(Effect.flip);
        expect((yield* refresh(third.refresh_token)).status).toBe(400);

        const revoked = yield* start;
        yield* handler(at("/oauth/mcp/revoke", form({ token: revoked.refresh_token })));
        yield* authenticate(revoked.access_token).pipe(Effect.flip);
        expect((yield* refresh(revoked.refresh_token)).status).toBe(400);
        const raced = yield* start;
        const results = yield* Effect.all(
          [refresh(raced.refresh_token), refresh(raced.refresh_token)],
          { concurrency: 2 },
        );
        // Reuse can revoke the session before the first caller reloads it. Either way
        // at most one exchange succeeds, and no credential from the grant survives.
        expect(results.filter((response) => response.ok).length).toBeLessThanOrEqual(1);
        yield* authenticate(raced.access_token).pipe(Effect.flip);
        for (const response of results) {
          if (response.status === 200) {
            const issued = yield* json<{ access_token: string; refresh_token: string }>(response);
            yield* authenticate(issued.access_token).pipe(Effect.flip);
            expect((yield* refresh(issued.refresh_token)).status).toBe(400);
          } else {
            expect(response.status).toBe(400);
            expect(yield* json<unknown>(response)).toMatchObject({ error: "invalid_grant" });
          }
        }
        const idle = yield* start;
        yield* TestClock.adjust("30 days");
        expect((yield* refresh(idle.refresh_token)).status).toBe(400);
      }),
    ),
);

it.effect("signs in a hosted agent with an https callback that asked for a client secret", () =>
  withRoutes((handler, auth) =>
    Effect.gen(function* () {
      const callbackUrl = "https://bot.example/oauth/callback";
      const registered = yield* handler(
        at("/oauth/mcp/register", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: encodeJson({
            client_name: "Hosted bot",
            redirect_uris: [callbackUrl],
            token_endpoint_auth_method: "client_secret_post",
          }),
        }),
      );
      expect(registered.status).toBe(201);
      const client = (yield* json<unknown>(registered)) as {
        client_id: string;
        token_endpoint_auth_method: string;
      };
      expect(client.token_endpoint_auth_method).toBe("none");

      const params = authorizeParams(client.client_id, callbackUrl);
      const details = yield* handler(postJson("/oauth/mcp/approval", params)).pipe(
        Effect.flatMap(json<Record<string, unknown>>),
      );
      expect(details).toMatchObject({ clientName: "Hosted bot", redirectHost: "bot.example" });

      const pairing = yield* auth.issuePairingCredential();
      const approved = yield* decide(handler, params, {
        _tag: "pairing-code",
        access: "approval-required",
        code: pairing.credential,
      });
      const callback = new URL(approved.redirectTo!);
      expect(`${callback.origin}${callback.pathname}`).toBe(callbackUrl);

      const tokenResponse = yield* handler(
        at(
          "/oauth/mcp/token",
          form({
            grant_type: "authorization_code",
            code: callback.searchParams.get("code")!,
            redirect_uri: callbackUrl,
            client_id: client.client_id,
            client_secret: "unused",
            code_verifier: verifier,
          }),
        ),
      );
      expect(tokenResponse.status).toBe(200);
      const token = (yield* json<unknown>(tokenResponse)) as { access_token: string };
      expect(token).not.toHaveProperty("refresh_token");
      expect(token).toMatchObject({ expires_in: expect.closeTo(30 * 86400, -1) });
      const signedIn = yield* auth.authenticateMcpClient(
        HttpServerRequest.fromWeb(
          at("/mcp", { headers: { authorization: `Bearer ${token.access_token}` } }),
        ),
      );
      expect(signedIn).toMatchObject({ label: "Hosted bot", access: "approval-required" });
    }),
  ),
);

it.effect("issues no session for a sign-in approved before all other sessions were revoked", () =>
  withRoutes((handler, auth) =>
    Effect.gen(function* () {
      const clientId = yield* registeredClientId(handler);
      const params = authorizeParams(clientId);
      const approved = yield* decide(handler, params, {
        _tag: "pairing-code",
        access: "approval-required",
        code: (yield* auth.issuePairingCredential()).credential,
      });
      const code = new URL(approved.redirectTo!).searchParams.get("code")!;
      const owner = yield* auth.issueSession();
      yield* auth.revokeOtherClientSessions(owner.sessionId);

      const response = yield* handler(
        at(
          "/oauth/mcp/token",
          form({
            grant_type: "authorization_code",
            code,
            redirect_uri: params.redirect_uri,
            client_id: clientId,
            code_verifier: verifier,
          }),
        ),
      );
      expect(response.status).toBe(400);
      expect(yield* json<unknown>(response)).toEqual({
        error: "invalid_grant",
        error_description: "The authorization code is invalid or expired.",
      });
      expect((yield* auth.listSessions()).map((session) => session.sessionId)).toEqual([
        owner.sessionId,
      ]);
    }),
  ),
);

it.effect("rejects a wrong PKCE verifier and spends the code", () =>
  withRoutes((handler, auth) =>
    Effect.gen(function* () {
      const clientId = yield* registeredClientId(handler);
      const pairing = yield* auth.issuePairingCredential();
      const params = authorizeParams(clientId);
      const approved = yield* decide(handler, params, {
        _tag: "pairing-code",
        access: "approval-required",
        code: pairing.credential,
      });
      const code = new URL(approved.redirectTo!).searchParams.get("code")!;
      const exchange = (codeVerifier: string) =>
        handler(
          at(
            "/oauth/mcp/token",
            form({
              grant_type: "authorization_code",
              code,
              redirect_uri: params.redirect_uri,
              client_id: clientId,
              code_verifier: codeVerifier,
            }),
          ),
        );
      const wrong = yield* exchange("b".repeat(64));
      expect(wrong.status).toBe(400);
      expect(yield* json<unknown>(wrong)).toMatchObject({ error: "invalid_grant" });
      expect((yield* exchange(verifier)).status).toBe(400);
    }),
  ),
);

it.effect(
  "denies and refuses codes bound to another client's key or without the scopes it grants",
  () =>
    withRoutes((handler, auth) =>
      Effect.gen(function* () {
        const clientId = yield* registeredClientId(handler);
        const params = authorizeParams(clientId);

        const denied = yield* decide(handler, params, { _tag: "deny" });
        const deniedUrl = new URL(denied.redirectTo!);
        expect(deniedUrl.searchParams.get("error")).toBe("access_denied");
        expect(deniedUrl.searchParams.get("state")).toBe("state-1");

        const approveWith = (code: string) =>
          decide(handler, params, { _tag: "pairing-code", access: "auto", code });

        const bound = yield* auth.createPairingLink({
          proofKeyThumbprint: "device-key-thumbprint",
        });
        expect((yield* approveWith(bound.credential)).status).toBe(400);
        const stillValid = yield* auth
          .exchangeBootstrapCredentialForAccessToken(
            bound.credential,
            undefined,
            { deviceType: "mobile" },
            { proofKeyThumbprint: "device-key-thumbprint" },
          )
          .pipe(
            Effect.as(true),
            Effect.orElseSucceed(() => false),
          );
        expect(stillValid).toBe(true);

        const readOnly = yield* auth.issuePairingCredential({ scopes: ["orchestration:read"] });
        const readOnlyResponse = yield* approveWith(readOnly.credential);
        expect(readOnlyResponse.status).toBe(400);
        expect(readOnlyResponse.message).toContain("cannot grant this access");
        const operator = yield* auth.issuePairingCredential({
          scopes: ["orchestration:read", "orchestration:operate"],
        });
        const operatorFull = yield* decide(handler, params, {
          _tag: "pairing-code",
          access: "full-access",
          code: operator.credential,
        });
        expect(operatorFull.status).toBe(400);

        const readOnlyApproval = yield* decide(handler, params, {
          _tag: "pairing-code",
          access: "read-only",
          code: readOnly.credential,
        });
        expect(readOnlyApproval.status).toBe(200);
        const readOnlyToken = yield* handler(
          at(
            "/oauth/mcp/token",
            form({
              grant_type: "authorization_code",
              code: new URL(readOnlyApproval.redirectTo!).searchParams.get("code")!,
              redirect_uri: params.redirect_uri,
              client_id: clientId,
              code_verifier: verifier,
              resource: `${ORIGIN}/mcp`,
            }),
          ),
        ).pipe(Effect.flatMap(json<{ access_token: string; scope: string }>));
        expect(readOnlyToken.scope).toBe("orchestration:read");
        const readOnlyClient = yield* auth.authenticateMcpClient(
          HttpServerRequest.fromWeb(
            at("/mcp", { headers: { authorization: `Bearer ${readOnlyToken.access_token}` } }),
          ),
        );
        expect(readOnlyClient.access).toBe("read-only");
      }),
    ),
);

it.effect("an app approval code approves only an app sign-in, at its own level", () =>
  withRoutes((handler, auth) =>
    Effect.gen(function* () {
      const clientId = yield* registeredClientId(handler);
      const params = authorizeParams(clientId);
      const issued = yield* auth.issuePairingCredential({ access: "approval-required" });
      expect(issued.access).toBe("approval-required");
      const code = issued.credential;
      expect(code).toMatch(/^SUPERVISED-[2-9A-HJ-NP-Z]{12}$/);

      // Signing in a browser, a token exchange and linking all refuse it and leave it unspent.
      const browser = yield* handler(
        at("/api/auth/browser-session", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: encodeJson({ credential: code }),
        }),
      );
      expect(browser.status).toBe(401);
      const exchanged = yield* auth
        .exchangeBootstrapCredentialForAccessToken(code, undefined, { deviceType: "bot" })
        .pipe(Effect.flip);
      expect(exchanged._tag).toBe("ServerAuthInvalidCredentialError");
      const peer = yield* handler(
        at("/oauth/mcp/register", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: encodeJson({
            client_name: "Studio",
            software_id: MCP_PEER_LINK_SOFTWARE_ID,
            redirect_uris: [REDIRECT],
          }),
        }),
      ).pipe(Effect.flatMap(json<{ client_id: string }>));
      const linked = yield* decide(handler, authorizeParams(peer.client_id), {
        _tag: "pairing-code",
        access: "approval-required",
        code,
      });
      expect(linked.status).toBe(400);

      // Supervised and Auto share scopes, so only the code's own level may spend it.
      const otherLevel = yield* decide(handler, params, {
        _tag: "pairing-code",
        access: "auto",
        code,
      });
      expect(otherLevel.status).toBe(400);

      const approved = yield* decide(handler, params, {
        _tag: "pairing-code",
        access: "approval-required",
        code: code.toLowerCase(),
      });
      expect(approved.status).toBe(200);
      const token = yield* handler(
        at(
          "/oauth/mcp/token",
          form({
            grant_type: "authorization_code",
            code: new URL(approved.redirectTo!).searchParams.get("code")!,
            redirect_uri: params.redirect_uri,
            client_id: clientId,
            code_verifier: verifier,
          }),
        ),
      ).pipe(Effect.flatMap(json<{ access_token: string }>));
      const signedIn = yield* auth.authenticateMcpClient(
        HttpServerRequest.fromWeb(
          at("/mcp", { headers: { authorization: `Bearer ${token.access_token}` } }),
        ),
      );
      expect(signedIn.access).toBe("approval-required");
      expect(
        (yield* decide(handler, params, {
          _tag: "pairing-code",
          access: "approval-required",
          code,
        })).status,
      ).toBe(400);
    }),
  ),
);

it.effect(
  "sends an app sign-in on the linked tunnel to the hosted app, and a link to its own page",
  () =>
    Effect.gen(function* () {
      const handoff = (tunnelHostname: string, peerLink = false) =>
        withRoutes(
          (handler) =>
            Effect.gen(function* () {
              const registered = yield* handler(
                at("/oauth/mcp/register", {
                  method: "POST",
                  headers: { "content-type": "application/json" },
                  body: encodeJson({
                    client_name: "Agent",
                    redirect_uris: [REDIRECT],
                    token_endpoint_auth_method: "none",
                    ...(peerLink ? { software_id: MCP_PEER_LINK_SOFTWARE_ID } : {}),
                  }),
                }),
              ).pipe(Effect.flatMap(json<{ client_id: string }>));
              const query = new URLSearchParams(
                authorizeParams(registered.client_id, "http://localhost:51234/callback"),
              );
              const response = yield* handler(at(`/oauth/mcp/authorize?${query}`));
              return { location: response.headers.get("location")!, query: query.toString() };
            }),
          { ...notLinked, linked: true, tunnelHostname },
        );

      const onTunnel = yield* handoff("box.example.ts.net");
      const hosted = new URL(onTunnel.location);
      expect(`${hosted.origin}${hosted.pathname}`).toBe("https://app.t3.codes/approve-agent");
      expect(hosted.searchParams.get("environment")).toEqual(expect.any(String));
      hosted.searchParams.delete("environment");
      expect(hosted.searchParams.toString()).toBe(onTunnel.query);

      const elsewhere = yield* handoff("other.t3coderelay.com");
      expect(elsewhere.location).toBe(`/connect-agent?${elsewhere.query}`);
      const peerLink = yield* handoff("box.example.ts.net", true);
      expect(peerLink.location).toBe(`/connect-agent?${peerLink.query}`);
    }),
);

it.effect("one-click approves only access the browser session holds the scopes for", () =>
  withRoutes((handler, auth) =>
    Effect.gen(function* () {
      const clientId = yield* registeredClientId(handler);
      const params = authorizeParams(clientId);
      const browserCookie = (scopes: NonNullable<AuthCreatePairingCredentialInput["scopes"]>) =>
        Effect.gen(function* () {
          const pairing = yield* auth.issuePairingCredential({ scopes });
          const response = yield* handler(
            at("/api/auth/browser-session", {
              method: "POST",
              headers: { "content-type": "application/json" },
              body: encodeJson({ credential: pairing.credential }),
            }),
          );
          return response.headers.getSetCookie()[0]!.split(";", 1)[0]!;
        });
      const details = (cookie: string) =>
        handler(postJson("/oauth/mcp/approval", params, cookie)).pipe(
          Effect.flatMap(json<{ csrfToken?: string; oneClickAccess?: ReadonlyArray<string> }>),
        );

      const admin = yield* browserCookie([...AuthStandardClientScopes]);
      const adminDetails = yield* details(admin);
      expect(adminDetails.csrfToken).toEqual(expect.any(String));
      expect(adminDetails.oneClickAccess).toEqual([
        "read-only",
        "approval-required",
        "auto-accept-edits",
        "auto",
        "full-access",
      ]);
      const oneClick = yield* decide(
        handler,
        params,
        { _tag: "browser-session", access: "auto", csrfToken: adminDetails.csrfToken! },
        admin,
      );
      expect(new URL(oneClick.redirectTo!).searchParams.get("code")).toEqual(expect.any(String));

      const accessOnly = yield* browserCookie(["access:read", "access:write"]);
      expect((yield* details(accessOnly)).csrfToken).toBeUndefined();
      const forged = yield* decide(
        handler,
        params,
        { _tag: "browser-session", access: "auto", csrfToken: "forged" },
        accessOnly,
      );
      expect(forged.status).toBe(400);
      expect(forged.message).toContain("Enter a pairing code instead");

      const reader = yield* browserCookie(["access:write", "orchestration:read"]);
      const readerDetails = yield* details(reader);
      expect(readerDetails.csrfToken).toEqual(expect.any(String));
      expect(readerDetails.oneClickAccess).toEqual(["read-only"]);
      const tooBroad = yield* decide(
        handler,
        params,
        { _tag: "browser-session", access: "auto", csrfToken: readerDetails.csrfToken! },
        reader,
      );
      expect(tooBroad.status).toBe(400);
      const readOnly = yield* decide(
        handler,
        params,
        { _tag: "browser-session", access: "read-only", csrfToken: readerDetails.csrfToken! },
        reader,
      );
      expect(new URL(readOnly.redirectTo!).searchParams.get("code")).toEqual(expect.any(String));

      // The hosted app approves with the owner's T3 Connect session, which sends no cookie.
      const connect = `Bearer ${(yield* auth.issueSession({ scopes: [...AuthStandardClientScopes] })).token}`;
      const connectDetails = yield* details(connect);
      expect(connectDetails.oneClickAccess).toContain("full-access");
      const viaConnect = yield* decide(
        handler,
        params,
        { _tag: "browser-session", access: "auto", csrfToken: connectDetails.csrfToken! },
        connect,
      );
      expect(new URL(viaConnect.redirectTo!).searchParams.get("code")).toEqual(expect.any(String));

      // The hosted app may load and decide with two credentials minted for the same browser key.
      const key = makeDpopKey();
      const dpopSession = (thumbprint: string) =>
        auth.issuePairingCredential({ scopes: [...AuthStandardClientScopes] }).pipe(
          Effect.flatMap((pairing) =>
            auth.exchangeBootstrapCredentialForAccessToken(
              pairing.credential,
              undefined,
              { deviceType: "desktop" },
              { proofKeyThumbprint: thumbprint },
            ),
          ),
          Effect.map((exchanged) => exchanged.access_token),
        );
      const iat = Math.floor((yield* Clock.currentTimeMillis) / 1_000);
      const dpopHeaders = (signer: typeof key, token: string, path: string) => ({
        authorization: `DPoP ${token}`,
        dpop: signer.sign({ method: "POST", url: `${ORIGIN}${path}`, token, iat }),
      });
      const loadedWith = yield* dpopSession(key.thumbprint);
      const loaded = yield* handler(
        postJson(
          "/oauth/mcp/approval",
          params,
          dpopHeaders(key, loadedWith, "/oauth/mcp/approval"),
        ),
      ).pipe(Effect.flatMap(json<{ csrfToken?: string }>));
      const renewed = yield* dpopSession(key.thumbprint);
      const sameKey = yield* decide(
        handler,
        params,
        { _tag: "browser-session", access: "auto", csrfToken: loaded.csrfToken! },
        dpopHeaders(key, renewed, "/oauth/mcp/decision"),
      );
      expect(new URL(sameKey.redirectTo!).searchParams.get("code")).toEqual(expect.any(String));
      const otherKey = makeDpopKey();
      const elsewhere = yield* decide(
        handler,
        params,
        { _tag: "browser-session", access: "auto", csrfToken: loaded.csrfToken! },
        dpopHeaders(otherKey, yield* dpopSession(otherKey.thumbprint), "/oauth/mcp/decision"),
      );
      expect(elsewhere.status).toBe(400);
    }),
  ),
);

it("matches loopback redirects on everything but the port, and https redirects exactly", () => {
  const matches = McpOAuth.redirectMatches;
  expect(matches("http://localhost/callback", "http://localhost:9/callback")).toBe(true);
  expect(matches("http://127.0.0.1:1/callback", "http://127.0.0.1:2/callback")).toBe(true);
  expect(matches("http://localhost/callback", "http://127.0.0.1/callback")).toBe(false);
  expect(matches("http://localhost/callback", "https://localhost/callback")).toBe(false);
  expect(matches("https://bot.example/cb", "https://bot.example/cb")).toBe(true);
  expect(matches("https://bot.example/cb", "https://bot.example:8443/cb")).toBe(false);
  expect(matches("https://bot.example/cb", "https://bot.example/cb?x=1")).toBe(false);
  expect(matches("https://bot.example/cb", "https://evil.example/cb")).toBe(false);
});

it.effect(
  "gives outside clients thread links that do not need T3 Connect when a policy turns it off",
  () => {
    const layerPolicy = ManagedPolicy.layerTest({
      schemaVersion: 1,
      organization: "Example",
      limits: { connect: false },
    });
    const layerAuth = EnvironmentAuth.layer.pipe(
      Layer.provide(layerPolicy),
      Layer.provide(Sqlite.layerMemory),
      Layer.provideMerge(ServerSecretStore.layer),
      Layer.provideMerge(ServerEnvironment.layerIdentity),
      Layer.provide(layerConfig),
    );
    const layerSettings = Layer.unwrap(
      ManagedPolicy.ManagedPolicy.pipe(
        Effect.map((policy) => ServerSettings.layerTest({}, policy.summary)),
      ),
    ).pipe(Layer.provide(layerPolicy));
    return Effect.gen(function* () {
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const authenticator = yield* McpHttpServer.McpClientAuthenticator;
      const client = yield* auth.issueMcpClientSession({
        label: "Script",
        access: "full-access",
        peerLink: false,
        client: { deviceType: "bot" },
      });
      const scope = yield* authenticator.authenticate(
        HttpServerRequest.fromWeb(
          new Request("http://127.0.0.1:39123/mcp", {
            headers: { authorization: `Bearer ${client.token}` },
          }),
        ),
      );
      expect(scope).toBeDefined();
      const link = McpInvocationContext.threadLinkFor(scope!, ThreadId.make("thread-1"));
      expect(link.startsWith("https://app.t3.codes/")).toBe(false);
    }).pipe(
      Effect.provide(
        McpOAuth.layerMcpClientAuthenticator.pipe(
          Layer.provideMerge(layerAuth),
          Layer.provideMerge(layerPolicy),
          Layer.provideMerge(layerSettings),
          Layer.provideMerge(
            Layer.succeed(ServerEnvironment.ServerEnvironment, {
              getEnvironmentId: Effect.succeed(EnvironmentId.make("environment-1")),
              getDescriptor: Effect.die("unused"),
            }),
          ),
          Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        ),
      ),
    );
  },
);

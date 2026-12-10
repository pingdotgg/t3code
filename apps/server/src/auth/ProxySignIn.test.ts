import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  AuthStandardClientScopes,
  type EnvironmentId,
  type ManagedPolicyDocument,
} from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import * as TestClock from "effect/testing/TestClock";

import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import { makeDpopKey } from "./dpop.testkit.ts";
import * as EnvironmentAuth from "./EnvironmentAuth.ts";
import * as PairingGrantStore from "./PairingGrantStore.ts";
import * as ProxyIdentity from "./ProxyIdentity.ts";
import {
  GATEWAY_ORIGIN,
  type Gateway,
  makeGateway,
  proxySignInPolicy,
} from "./proxyIdentity.testkit.ts";
import * as ServerSecretStore from "./ServerSecretStore.ts";
import * as SessionStore from "./SessionStore.ts";

const HOST = new URL(GATEWAY_ORIGIN).host;
const requestMetadata = { deviceType: "desktop" as const, ipAddress: "10.0.0.7" };

const layerConfig = ServerConfig.layerTest(process.cwd(), { prefix: "t3-proxy-sign-in-test-" });

const layerAuth = (gateway: Gateway, policy: ManagedPolicyDocument | undefined) =>
  EnvironmentAuth.layer.pipe(
    Layer.provide(gateway.layerHttp),
    Layer.provide(ManagedPolicy.layerTest(policy)),
    Layer.provideMerge(ServerSecretStore.layer),
    Layer.provideMerge(SqlitePersistence.layerMemory),
    Layer.provideMerge(ServerEnvironment.layerIdentity),
    Layer.provideMerge(layerConfig),
  );

/** Builds auth again over the same database and secrets, as a restart under `policy` would. */
const restart = (gateway: Gateway, policy: ManagedPolicyDocument | undefined) =>
  rebuild(EnvironmentAuth.makeServing, gateway, policy);

/** As `restart`, for a `t3` command run beside the server from a shell with `policy`. */
const runCommand = (gateway: Gateway, policy: ManagedPolicyDocument | undefined) =>
  rebuild(EnvironmentAuth.make, gateway, policy);

const rebuild = <E, R>(
  build: Effect.Effect<Auth, E, R>,
  gateway: Gateway,
  policy: ManagedPolicyDocument | undefined,
) =>
  build.pipe(
    Effect.provide(
      // Fresh, or the layer built for the first policy would answer for every later one.
      Layer.fresh(ProxyIdentity.layer).pipe(
        Layer.provide(gateway.layerHttp),
        Layer.provideMerge(ManagedPolicy.layerTest(policy)),
      ),
    ),
  );

/** Alice and Bob with the same grant, so only who they are tells their sessions apart. */
const sameGrantPolicy = (gateway: Gateway) =>
  proxySignInPolicy(gateway, {
    assignments: [
      { sub: "alice", grant: "standard" },
      { sub: "bob", grant: "standard" },
    ],
  });

type Auth = EnvironmentAuth.EnvironmentAuth["Service"];
type DpopKey = ReturnType<typeof makeDpopKey>;

const request = (input: {
  readonly method: string;
  readonly path: string;
  readonly headers?: Readonly<Record<string, string>>;
  readonly host?: string;
}) =>
  ({
    method: input.method,
    url: input.path,
    protocol: "https",
    cookies: {},
    headers: { host: input.host ?? HOST, ...input.headers },
  }) as never;

/** What a device sends through the gateway to get a session as `sub`. */
const signIn = Effect.fn("signIn")(function* (
  auth: Auth,
  gateway: Gateway,
  key: DpopKey,
  sub: string,
  options?: {
    readonly environmentId?: EnvironmentId;
    readonly expiresInSeconds?: number;
    readonly headers?: Readonly<Record<string, string>>;
    readonly host?: string;
    readonly proof?: string;
  },
) {
  const now = yield* Clock.currentTimeMillis;
  const environmentId =
    options?.environmentId ??
    (yield* (yield* ServerEnvironment.ServerEnvironmentIdentity).getEnvironmentId);
  const url = `${GATEWAY_ORIGIN}/api/auth/proxy-session`;
  return yield* auth.createProxySession(
    request({
      method: "POST",
      path: "/api/auth/proxy-session",
      ...(options?.host === undefined ? {} : { host: options.host }),
      headers: {
        [gateway.header]: gateway.sign({
          sub,
          now,
          ...(options?.expiresInSeconds === undefined
            ? {}
            : { expiresInSeconds: options.expiresInSeconds }),
        }),
        dpop: options?.proof ?? key.sign({ method: "POST", url, iat: Math.floor(now / 1_000) }),
        ...options?.headers,
      },
    }),
    { environmentId },
    requestMetadata,
  );
});

/** An authenticated request with `token`, carrying the gateway's sign-in for `sub` if given. */
const use = Effect.fn("use")(function* (
  auth: Auth,
  gateway: Gateway,
  key: DpopKey,
  token: string,
  sub?: string,
) {
  const now = yield* Clock.currentTimeMillis;
  const url = `${GATEWAY_ORIGIN}/api/projects`;
  return yield* auth.authenticateHttpRequest(
    request({
      method: "GET",
      path: "/api/projects",
      headers: {
        authorization: `DPoP ${token}`,
        dpop: key.sign({ method: "GET", url, token, iat: Math.floor(now / 1_000) }),
        ...(sub === undefined ? {} : { [gateway.header]: gateway.sign({ sub, now }) }),
      },
    }),
  );
});

const renew = Effect.fn("renew")(function* (
  auth: Auth,
  gateway: Gateway,
  key: DpopKey,
  token: string,
  sub?: string,
  expiresInSeconds?: number,
) {
  const now = yield* Clock.currentTimeMillis;
  return yield* auth.renewAccessToken(
    token,
    key.thumbprint,
    Effect.void,
    request({
      method: "POST",
      path: "/oauth/token",
      headers:
        sub === undefined
          ? {}
          : {
              [gateway.header]: gateway.sign({
                sub,
                now,
                ...(expiresInSeconds === undefined ? {} : { expiresInSeconds }),
              }),
            },
    }),
  );
});

const refusal = <A, E extends { readonly _tag: string }, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.flip,
    Effect.map((error) =>
      "code" in error ? error.code : "reason" in error ? error.reason : error._tag,
    ),
  );

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))("proxy sign-in", (it) => {
  it.effect("issues a device-bound session only on an explicit, single-use request", () => {
    const gateway = makeGateway("aws-alb");
    return Effect.gen(function* () {
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const key = makeDpopKey();
      const now = yield* Clock.currentTimeMillis;

      // The gateway's sign-in alone is no credential.
      const bare = yield* auth
        .authenticateHttpRequest(
          request({
            method: "GET",
            path: "/api/projects",
            headers: { [gateway.header]: gateway.sign({ sub: "alice", now }) },
          }),
        )
        .pipe(Effect.flip);
      assert.strictEqual(bare._tag, "ServerAuthMissingCredentialError");

      const alice = yield* signIn(auth, gateway, key, "alice");
      assert.strictEqual(alice.token_type, "DPoP");
      assert.strictEqual(alice.expires_in, 300);
      assert.strictEqual(alice.scope, AuthStandardClientScopes.join(" "));
      assert.strictEqual(alice.resumeUntil.epochMilliseconds, now + 12 * 60 * 60 * 1_000);
      // A version of its own, which a build from before proxy sign-in refuses outright.
      assert.strictEqual(
        JSON.parse(Buffer.from(alice.access_token.split(".")[0]!, "base64url").toString()).v,
        3,
      );

      const bob = yield* signIn(auth, gateway, makeDpopKey(), "bob");
      assert.strictEqual(bob.scope, "orchestration:read");
      assert.notStrictEqual(bob.principalId, alice.principalId);

      // The proof that got a session cannot get a second one.
      const proof = key.sign({
        method: "POST",
        url: `${GATEWAY_ORIGIN}/api/auth/proxy-session`,
        iat: Math.floor(now / 1_000),
      });
      yield* signIn(auth, gateway, key, "alice", { proof });
      const replayed = yield* signIn(auth, gateway, key, "alice", { proof }).pipe(Effect.flip);
      assert.strictEqual(
        replayed._tag === "ServerAuthInvalidCredentialError" && replayed.dpopFailureReason,
        "replay",
      );

      const cases = [
        [{ environmentId: "another-environment" as EnvironmentId }, "environment_mismatch"],
        [{ headers: { authorization: `DPoP ${alice.access_token}` } }, "conflicting_credential"],
        // Reached around the gateway, at an address the proof was not made for.
        [{ host: "192.168.1.50:3773" }, "proxy_access_denied"],
      ] as const;
      for (const [options, expected] of cases) {
        assert.strictEqual(
          yield* refusal(signIn(auth, gateway, makeDpopKey(), "alice", options)),
          expected,
        );
      }
      assert.strictEqual(
        yield* refusal(signIn(auth, gateway, makeDpopKey(), "mallory")),
        "proxy_access_denied",
      );
    }).pipe(Effect.provide(layerAuth(gateway, proxySignInPolicy(gateway))));
  });

  it.effect("needs the gateway's sign-in for the same person on every use", () => {
    const gateway = makeGateway("aws-alb");
    return Effect.gen(function* () {
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const key = makeDpopKey();
      const alice = yield* signIn(auth, gateway, key, "alice");

      const session = yield* use(auth, gateway, key, alice.access_token, "alice");
      assert.strictEqual(session.sessionId, alice.sessionId);
      assert.strictEqual(
        yield* refusal(use(auth, gateway, key, alice.access_token)),
        "proxy_sign_in_required",
      );
      assert.strictEqual(
        yield* refusal(use(auth, gateway, key, alice.access_token, "bob")),
        "proxy_access_denied",
      );
      // Another device cannot carry the session on, even signed in as the same person.
      const stolen = yield* use(auth, gateway, makeDpopKey(), alice.access_token, "alice").pipe(
        Effect.flip,
      );
      assert.strictEqual(stolen._tag, "ServerAuthInvalidCredentialError");

      // Asked for on the route older clients use, which gives them a ticket bound to no key,
      // a proxy session still gets the RPC ticket: nothing of its opens that socket keyless.
      const bare = yield* auth.issueWebSocketTicket(session);
      const bareClaims = JSON.parse(
        Buffer.from(Redacted.value(bare.ticket).split(".")[0]!, "base64url").toString(),
      );
      assert.deepStrictEqual([bareClaims.aud, bareClaims.jkt], ["rpc", key.thumbprint]);

      // A socket upgrade crosses the gateway too.
      const ticket = yield* auth.issueWebSocketTicket(session, { use: "media" });
      const upgrade = (sub?: string) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          return yield* auth.authenticateWebSocketUpgrade(
            request({
              method: "GET",
              path: `/ws?wsTicket=${encodeURIComponent(Redacted.value(ticket.ticket))}`,
              headers: sub === undefined ? {} : { [gateway.header]: gateway.sign({ sub, now }) },
            }),
            "media",
          );
        });
      assert.strictEqual((yield* upgrade("alice")).sessionId, alice.sessionId);
      assert.strictEqual(yield* refusal(upgrade()), "proxy_sign_in_required");
      assert.strictEqual(yield* refusal(upgrade("bob")), "proxy_access_denied");

      // A link this session minted serves only its person, while the session lives.
      const asset = (sub?: string) =>
        Effect.gen(function* () {
          const now = yield* Clock.currentTimeMillis;
          return yield* auth.admitAssetRequest(
            request({
              method: "GET",
              path: "/api/assets/token/file.png",
              headers: sub === undefined ? {} : { [gateway.header]: gateway.sign({ sub, now }) },
            }),
            alice.sessionId,
          );
        });
      assert.deepStrictEqual(
        [yield* asset("alice"), yield* asset(), yield* asset("bob")],
        [true, false, false],
      );
      yield* auth.revokeOwnProxySession(session);
      assert.strictEqual(yield* asset("alice"), false);
      assert.strictEqual(
        yield* refusal(use(auth, gateway, key, alice.access_token, "alice")),
        "session_ended",
      );
    }).pipe(Effect.provide(layerAuth(gateway, proxySignInPolicy(gateway))));
  });

  it.effect("bounds access by the lease, the assertion and a fixed resume deadline", () => {
    const gateway = makeGateway("aws-alb");
    return Effect.gen(function* () {
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const key = makeDpopKey();
      const issuedAt = yield* Clock.currentTimeMillis;
      // The gateway's word runs out in two minutes, so the lease does too.
      const alice = yield* signIn(auth, gateway, key, "alice", { expiresInSeconds: 120 });
      assert.strictEqual(alice.expires_in, 120);

      const row = Effect.gen(function* () {
        const admin = yield* auth.listSessions();
        const session = admin.find((entry) => entry.sessionId === alice.sessionId);
        return {
          resumeUntil: session?.expiresAt.epochMilliseconds,
          accessUntil: session?.proxySignIn?.accessUntil.epochMilliseconds,
        };
      });
      assert.deepStrictEqual(yield* row, {
        resumeUntil: issuedAt + 12 * 60 * 60 * 1_000,
        accessUntil: issuedAt + 120_000,
      });

      // Past the lease the token is spent, but still good for renewing through the gateway.
      yield* TestClock.adjust("3 minutes");
      const expired = yield* use(auth, gateway, key, alice.access_token, "alice").pipe(Effect.flip);
      assert.strictEqual(expired._tag, "ServerAuthInvalidCredentialError");
      assert.strictEqual(
        yield* refusal(renew(auth, gateway, key, alice.access_token)),
        "proxy_sign_in_required",
      );
      assert.strictEqual(
        yield* refusal(renew(auth, gateway, key, alice.access_token, "bob")),
        "proxy_access_denied",
      );
      const renewed = yield* renew(auth, gateway, key, alice.access_token, "alice");
      assert.strictEqual(renewed.expires_in, 300);
      assert.strictEqual(
        (yield* use(auth, gateway, key, renewed.access_token, "alice")).sessionId,
        alice.sessionId,
      );
      // Renewal moved the lease and nothing else.
      assert.deepStrictEqual(yield* row, {
        resumeUntil: issuedAt + 12 * 60 * 60 * 1_000,
        accessUntil: issuedAt + 3 * 60_000 + 300_000,
      });

      // Near the deadline a lease is clipped to it, and after it only a new sign-in helps.
      yield* TestClock.adjust("715 minutes");
      const last = yield* renew(auth, gateway, key, renewed.access_token, "alice");
      assert.strictEqual(last.expires_in, 120);
      yield* TestClock.adjust("2 minutes");
      assert.strictEqual(
        yield* refusal(renew(auth, gateway, key, last.access_token, "alice")),
        "session_ended",
      );
      assert.strictEqual(
        yield* refusal(use(auth, gateway, key, last.access_token, "alice")),
        "session_ended",
      );
    }).pipe(Effect.provide(layerAuth(gateway, proxySignInPolicy(gateway))));
  });

  it.effect(
    "ends open streams at the lease or on revocation, and keeps them through renewal",
    () => {
      const gateway = makeGateway("aws-alb");
      return Effect.gen(function* () {
        const auth = yield* EnvironmentAuth.EnvironmentAuth;
        const sessions = yield* SessionStore.SessionStore;
        const key = makeDpopKey();
        const watch = Effect.fn("watch")(function* (
          sessionId: Parameters<typeof sessions.revoke>[0],
        ) {
          const ended = yield* Deferred.make<void>();
          yield* sessions
            .awaitInvalidation(sessionId, key.thumbprint)
            .pipe(
              Effect.andThen(Deferred.succeed(ended, undefined)),
              Effect.forkScoped({ startImmediately: true }),
            );
          // Awaited where a stream must have ended, so no assertion races the watcher.
          return ended;
        });

        const renewedSession = yield* signIn(auth, gateway, key, "alice");
        const renewedEnded = yield* watch(renewedSession.sessionId);
        yield* TestClock.adjust("4 minutes");
        const renewed = yield* renew(auth, gateway, key, renewedSession.access_token, "alice");
        // Past the first lease: the renewal carried the stream.
        yield* TestClock.adjust("2 minutes");
        assert.isFalse(yield* Deferred.isDone(renewedEnded));

        // A newer session for the same device key is no successor: it may be someone else's.
        const other = yield* signIn(auth, gateway, key, "bob");
        const otherEnded = yield* watch(other.sessionId);
        yield* TestClock.adjust("181 seconds");
        yield* Deferred.await(renewedEnded);
        assert.isFalse(yield* Deferred.isDone(otherEnded));

        // A revoke ends the stream at once and beats a renewal that follows it.
        yield* auth.revokeSession(other.sessionId);
        yield* Deferred.await(otherEnded);
        assert.strictEqual(
          yield* refusal(renew(auth, gateway, key, other.access_token, "bob")),
          "session_ended",
        );
        assert.strictEqual(
          yield* refusal(renew(auth, gateway, key, renewed.access_token, "bob")),
          "proxy_access_denied",
        );

        // A renewal can also shorten the lease, when the gateway's word now runs out sooner.
        // The stream ends at the new deadline, not the one it was first waiting on.
        const shortened = yield* signIn(auth, gateway, key, "alice");
        const shortenedEnded = yield* watch(shortened.sessionId);
        yield* TestClock.adjust("1 minute");
        yield* renew(auth, gateway, key, shortened.access_token, "alice", 60);
        yield* TestClock.adjust("61 seconds");
        yield* Deferred.await(shortenedEnded);
      }).pipe(Effect.scoped, Effect.provide(layerAuth(gateway, sameGrantPolicy(gateway))));
    },
  );

  it.effect("revokes one proxy session and not the device's others, even past its lease", () => {
    const gateway = makeGateway("aws-alb");
    return Effect.gen(function* () {
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const sessions = yield* SessionStore.SessionStore;
      const key = makeDpopKey();
      const admin = yield* auth.issueSession();
      // The same device signs in twice. The first session's lease then lapses unrenewed.
      const lapsed = yield* signIn(auth, gateway, key, "alice");
      yield* TestClock.adjust("6 minutes");
      const current = yield* signIn(auth, gateway, key, "bob");

      assert.isTrue(yield* auth.revokeClientSession(admin.sessionId, lapsed.sessionId));
      const live = (yield* sessions.listActive()).map((session) => session.sessionId);
      assert.notInclude(live, lapsed.sessionId);
      assert.include(live, current.sessionId);
      assert.strictEqual(
        (yield* use(auth, gateway, key, current.access_token, "bob")).sessionId,
        current.sessionId,
      );
    }).pipe(Effect.provide(layerAuth(gateway, proxySignInPolicy(gateway))));
  });

  it.effect("refuses what ran out while a request was still being checked", () => {
    const gateway = makeGateway("aws-alb");
    return Effect.gen(function* () {
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const key = makeDpopKey();
      const alice = yield* signIn(auth, gateway, key, "alice");
      const accessUntil = Effect.map(
        auth.listSessions(),
        (rows) =>
          rows.find((row) => row.sessionId === alice.sessionId)?.proxySignIn?.accessUntil
            .epochMilliseconds,
      );
      const leaseAtIssue = yield* accessUntil;

      // The assertion runs out while the renewal's proof is recorded: no lease is written, so
      // the one still running is not cut short, and the device renews with a fresh assertion.
      const now = yield* Clock.currentTimeMillis;
      const lateRenewal = auth.renewAccessToken(
        alice.access_token,
        key.thumbprint,
        TestClock.adjust("90 seconds"),
        request({
          method: "POST",
          path: "/oauth/token",
          headers: {
            [gateway.header]: gateway.sign({ sub: "alice", now, expiresInSeconds: 60 }),
          },
        }),
      );
      assert.strictEqual(yield* refusal(lateRenewal), "proxy_sign_in_required");
      assert.strictEqual(yield* accessUntil, leaseAtIssue);
      assert.strictEqual(
        (yield* use(auth, gateway, key, alice.access_token, "alice")).sessionId,
        alice.sessionId,
      );

      // Verifying the sign-in waits on a slow key fetch, and the lease lapses meanwhile. The
      // assertion itself is still good; the session is what ended.
      // Two seconds of lease are left when the request arrives, and the fetch takes four.
      yield* TestClock.adjust("208 seconds");
      gateway.rotate();
      gateway.setDuringFetch(TestClock.adjust("4 seconds"));
      const started = yield* Clock.currentTimeMillis;
      const url = `${GATEWAY_ORIGIN}/api/projects`;
      const slow = yield* auth
        .authenticateHttpRequest(
          request({
            method: "GET",
            path: "/api/projects",
            headers: {
              authorization: `DPoP ${alice.access_token}`,
              dpop: key.sign({
                method: "GET",
                url,
                token: alice.access_token,
                iat: Math.floor(started / 1_000),
              }),
              [gateway.header]: gateway.sign({
                sub: "alice",
                now: started,
                expiresInSeconds: 3_600,
              }),
            },
          }),
        )
        .pipe(Effect.flip);
      assert.strictEqual(slow._tag, "ServerAuthInvalidCredentialError");
    }).pipe(Effect.provide(layerAuth(gateway, proxySignInPolicy(gateway))));
  });

  it.effect("accepts nothing but proxy sessions once sign-in is required", () => {
    const gateway = makeGateway("aws-alb");
    const optional = proxySignInPolicy(gateway);
    const required = proxySignInPolicy(gateway, { mode: "required" });
    return Effect.gen(function* () {
      const before = yield* EnvironmentAuth.EnvironmentAuth;
      const sessions = yield* SessionStore.SessionStore;
      const pairingLinks = yield* PairingGrantStore.PairingGrantStore;
      const key = makeDpopKey();

      // A box that was in use before the policy: a paired phone, a CLI token and an unused link.
      const link = yield* before.issuePairingCredential();
      const paired = yield* before.exchangeBootstrapCredentialForAccessToken(
        link.credential,
        undefined,
        requestMetadata,
      );
      const cli = yield* before.issueSession();
      const unused = yield* before.issuePairingCredential();
      const alice = yield* signIn(before, gateway, key, "alice");

      // Two devices on their way in over T3 Connect, which required sign-in turns off: one
      // waiting, and one already approved that has only to come back and spend its code.
      yield* before.issueConnectCredential({
        proofKeyThumbprint: makeDpopKey().thumbprint,
        requireApproval: false,
      });
      const approvedKey = makeDpopKey();
      const approved = yield* before.issueConnectCredential({
        proofKeyThumbprint: approvedKey.thumbprint,
        requireApproval: true,
      });
      const [waiting] = (yield* pairingLinks.listActive()).filter(
        (link) => link.connectDeviceRequest !== undefined,
      );
      assert.isTrue(yield* pairingLinks.approveConnectRequest(waiting!.id));

      // A `t3` command from a shell that names the required settings ends nothing. The
      // server that starts with them does.
      yield* runCommand(gateway, required);
      assert.lengthOf(yield* sessions.listActive(), 3);
      // The approved request is no longer listed, and is still there.
      assert.lengthOf(yield* pairingLinks.listActive(), 2);

      const auth = yield* restart(gateway, required);
      const live = (yield* sessions.listActive()).map((session) => session.sessionId);
      assert.deepStrictEqual(live, [alice.sessionId]);
      assert.lengthOf(yield* pairingLinks.listActive(), 0);
      // Nor can the approved device's code be spent, now or after a return to optional.
      assert.strictEqual(
        (yield* pairingLinks
          .consume(approved.credential, { proofKeyThumbprint: approvedKey.thumbprint })
          .pipe(Effect.flip))._tag,
        "UnavailableBootstrapCredentialError",
      );

      // The proxy session carries on; every other credential and way in is refused.
      assert.strictEqual(
        (yield* use(auth, gateway, key, alice.access_token, "alice")).sessionId,
        alice.sessionId,
      );
      const bearer = (token: string) =>
        auth.authenticateHttpRequest(
          request({
            method: "GET",
            path: "/api/projects",
            headers: {
              authorization: `Bearer ${token}`,
              [gateway.header]: gateway.sign({ sub: "alice", now: 0 }),
            },
          }),
        );
      assert.strictEqual(
        (yield* bearer(paired.access_token).pipe(Effect.flip))._tag,
        "ServerAuthInvalidCredentialError",
      );
      assert.strictEqual(
        (yield* bearer(cli.token).pipe(Effect.flip))._tag,
        "ServerAuthInvalidCredentialError",
      );
      assert.strictEqual(
        yield* refusal(
          auth.exchangeBootstrapCredentialForAccessToken(
            unused.credential,
            undefined,
            requestMetadata,
          ),
        ),
        "proxy_required",
      );
      assert.strictEqual(
        yield* refusal(auth.createBrowserSession(unused.credential, requestMetadata)),
        "proxy_required",
      );
      const refusedByPolicy = "ManagedPolicyRefusedError";
      assert.strictEqual((yield* Effect.flip(auth.createPairingLink()))._tag, refusedByPolicy);
      assert.strictEqual((yield* Effect.flip(auth.issueSession()))._tag, refusedByPolicy);
      assert.strictEqual(
        (yield* Effect.flip(
          auth.issueConnectCredential({
            proofKeyThumbprint: key.thumbprint,
            requireApproval: false,
          }),
        ))._tag,
        refusedByPolicy,
      );
      const agent = yield* auth
        .issueMcpClientSession({
          label: "Outside agent",
          access: "read-only",
          peerLink: false,
          client: requestMetadata,
        })
        .pipe(Effect.flip);
      assert.strictEqual(agent._tag, "ServerAuthInvalidCredentialError");
      // A link no session is bound to is one anybody past the gateway could open.
      assert.isFalse(
        yield* auth.admitAssetRequest(
          request({ method: "GET", path: "/api/assets/token/file.png" }),
          undefined,
        ),
      );

      // A session issued while a token was still live in optional mode gets no further either.
      const stillOptional = yield* restart(gateway, optional);
      const late = yield* stillOptional.issueSession();
      // Shown to the server already running in required mode, which never revoked it: the
      // refusal is the gate on every request, not the cleanup at startup.
      assert.strictEqual(
        yield* refusal(
          auth.authenticateHttpRequest(
            request({
              method: "GET",
              path: "/api/projects",
              headers: { authorization: `Bearer ${late.token}` },
            }),
          ),
        ),
        "proxy_required",
      );
    }).pipe(Effect.provide(layerAuth(gateway, optional)));
  });

  it.effect("revokes proxy sessions the current settings would not issue", () => {
    const gateway = makeGateway("aws-alb");
    const policy = proxySignInPolicy(gateway);
    const assignments = policy.limits!.proxySignIn!.assignments;
    return Effect.gen(function* () {
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const sessions = yield* SessionStore.SessionStore;
      const aliceKey = makeDpopKey();
      const alice = yield* signIn(auth, gateway, aliceKey, "alice");
      const bob = yield* signIn(auth, gateway, makeDpopKey(), "bob");
      const live = Effect.map(sessions.listActive(), (rows) =>
        rows.map((session) => session.sessionId).toSorted(),
      );

      // Unchanged settings keep both across a restart. So does a `t3` command, even from a
      // shell that carries none of the server's proxy settings.
      yield* restart(gateway, policy);
      yield* runCommand(gateway, undefined);
      assert.deepStrictEqual(yield* live, [alice.sessionId, bob.sessionId].toSorted());

      // Bob's scopes change, so his session was issued under settings that no longer exist.
      const widened = yield* restart(
        gateway,
        proxySignInPolicy(gateway, {
          assignments: [assignments[0], { sub: "bob", grant: "standard" }],
        }),
      );
      assert.deepStrictEqual(yield* live, [alice.sessionId]);
      // He can sign in again and gets the new grant.
      const bobAgain = yield* signIn(widened, gateway, makeDpopKey(), "bob");
      assert.strictEqual(bobAgain.scope, AuthStandardClientScopes.join(" "));

      // Alice is unassigned: her session ends and she cannot get another.
      const withoutAlice = yield* restart(
        gateway,
        proxySignInPolicy(gateway, { assignments: [{ sub: "bob", grant: "standard" }] }),
      );
      assert.deepStrictEqual(yield* live, [bobAgain.sessionId]);
      assert.strictEqual(
        yield* refusal(use(withoutAlice, gateway, aliceKey, alice.access_token, "alice")),
        "session_ended",
      );
      assert.strictEqual(
        yield* refusal(signIn(withoutAlice, gateway, aliceKey, "alice")),
        "proxy_access_denied",
      );

      // Another public origin, then no trust at all: nothing issued before survives.
      yield* restart(
        gateway,
        proxySignInPolicy(gateway, {
          assignments: [{ sub: "bob", grant: "standard" }],
          publicOrigin: "https://moved.example.com",
        }),
      );
      assert.deepStrictEqual(yield* live, []);
      const fresh = yield* restart(gateway, policy);
      yield* signIn(fresh, gateway, makeDpopKey(), "alice");
      const untrusted = yield* restart(gateway, undefined);
      assert.deepStrictEqual(yield* live, []);
      assert.strictEqual(
        yield* refusal(signIn(untrusted, gateway, makeDpopKey(), "alice")),
        "proxy_access_denied",
      );
    }).pipe(Effect.provide(layerAuth(gateway, policy)));
  });
});

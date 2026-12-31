import * as NodeServices from "@effect/platform-node/NodeServices";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import { expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";

import * as ConnectRenewal from "../auth/ConnectRenewal.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as SessionStore from "../auth/SessionStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as SqlitePersistence from "../persistence/Sqlite.ts";
import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as AccountSignIn from "./AccountSignIn.ts";
import { CLOUD_LINKED_USER_ID, CLOUD_LINK_REVOKED, RELAY_URL_SECRET } from "./config.ts";
import * as CloudConnectRenewal from "./ConnectRenewal.ts";
import * as ManagedEndpointRuntime from "./ManagedEndpointRuntime.ts";

const DEVICE = "device-key";
const bytes = (text: string) => new TextEncoder().encode(text);

const makeHost = () => {
  const world = {
    relay: 504 as number | { readonly hangs: Deferred.Deferred<void> },
    tunnelConnections: 4,
    signIn: { accountId: "user-1", signInId: "sign-in-1" } as AccountSignIn.LiveSignIn | null,
    /** Runs while the renewal waits for its checks. */
    meanwhile: Effect.void as Effect.Effect<void>,
    onTunnelCheck: Effect.void as Effect.Effect<void>,
    outbound: 0,
  };
  const layer = CloudConnectRenewal.layer.pipe(
    Layer.provideMerge(EnvironmentAuth.layer),
    Layer.provide([
      ManagedPolicy.layerTest(),
      SqlitePersistence.layerMemory,
      ServerEnvironment.layerIdentity,
      Layer.succeed(ManagedEndpointRuntime.CloudManagedEndpointRuntime, {
        applyConfig: () => Effect.die("unused"),
        readinessChanged: Stream.never,
        recoveryRequests: Stream.never,
        requestRecovery: () => Effect.void,
        restartConnector: () => Effect.succeed(false),
        tunnelConnected: Stream.never,
        tunnelWanted: Stream.never,
        withLinkStateLock: (effect) => effect,
        inspectConnector: Effect.suspend(() => world.onTunnelCheck).pipe(
          Effect.map(() => ({
            pid: 1,
            readyConnections: world.tunnelConnections,
            hostname: null,
            origin: null,
            protocol: null,
            connectedOrConfiguredAt: Effect.succeed(0),
            tunnelChanged: Effect.succeed(false),
          })),
        ),
      }),
      Layer.succeed(AccountSignIn.AccountSignIn, {
        verify: () =>
          Effect.suspend(() => {
            world.outbound += 1;
            return Effect.as(world.meanwhile, Option.fromNullOr(world.signIn));
          }),
      }),
      Layer.succeed(
        HttpClient.HttpClient,
        HttpClient.make((request) =>
          Effect.suspend(() => {
            world.outbound += 1;
            return typeof world.relay === "object"
              ? Deferred.succeed(world.relay.hangs, undefined).pipe(Effect.andThen(Effect.never))
              : Effect.succeed(
                  HttpClientResponse.fromWeb(request, new Response("", { status: world.relay })),
                );
          }),
        ),
      ),
    ]),
    Layer.provideMerge([ServerSecretStore.layer, ServerSettings.ServerSettingsService.layerTest()]),
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-connect-renewal-" })),
    Layer.provide([NodeServices.layer, NodeCrypto.layer]),
  );
  return { world, layer };
};

const setUp = Effect.gen(function* () {
  const auth = yield* EnvironmentAuth.EnvironmentAuth;
  const sessions = yield* SessionStore.SessionStore;
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const { renew } = yield* ConnectRenewal.ConnectRenewal;
  yield* secrets.set(CLOUD_LINKED_USER_ID, bytes("user-1"));
  yield* secrets.set(RELAY_URL_SECRET, bytes("https://relay.example.test"));
  const connect = (signInId = "sign-in-1") =>
    Effect.gen(function* () {
      const { credential } = yield* auth.issueConnectCredential({
        proofKeyThumbprint: DEVICE,
        requireApproval: false,
      });
      return yield* auth.exchangeBootstrapCredentialForAccessToken(
        credential,
        undefined,
        { deviceType: "mobile" },
        {
          proofKeyThumbprint: DEVICE,
          ...(signInId !== ""
            ? { connectApproval: { approvedAt: yield* clockNow, signInId } }
            : {}),
        },
      );
    });
  const tryRenew = (
    accessToken: string,
    proofKeyThumbprint = DEVICE,
    includeRpcWebSocketTicket?: boolean,
  ) =>
    renew({
      accessToken,
      accountToken: "live",
      proofKeyThumbprint,
      consumeProof: Effect.void,
      requestMetadata: { deviceType: "mobile" },
      ...(includeRpcWebSocketTicket ? { includeRpcWebSocketTicket: true } : {}),
    }).pipe(Effect.option);
  return { auth, sessions, secrets, connect, tryRenew };
});
const clockNow = Effect.clockWith((clock) => clock.currentTimeMillis);

it.effect("lets an approved device back in during an outage, for a day", () => {
  const { layer } = makeHost();
  return Effect.gen(function* () {
    const { auth, sessions, connect, tryRenew } = yield* setUp;
    const first = yield* connect();
    // Asleep past its token's hour.
    yield* TestClock.adjust("2 hours");
    const renewed = Option.getOrThrow(yield* tryRenew(first.access_token));
    expect(renewed.expires_in).toBe(first.expires_in);
    expect(renewed.scope).toBe(first.scope);
    expect(renewed.websocket_ticket).toBeUndefined();
    yield* sessions.verify(renewed.access_token);

    // Requesting an RPC ticket with outage renewal binds it to the renewed session and device key.
    const bundled = Option.getOrThrow(yield* tryRenew(renewed.access_token, DEVICE, true));
    expect(bundled.websocket_ticket).toBeDefined();
    const verifiedTicket = yield* sessions.verifyWebSocketToken(
      Redacted.value(bundled.websocket_ticket!.ticket),
    );
    expect(verifiedTicket.audience).toBe("rpc");
    expect(verifiedTicket.proofKeyThumbprint).toBe(DEVICE);

    // Renewing doesn't move the approval, so a chain of them ends too.
    yield* TestClock.adjust("20 hours");
    const late = Option.getOrThrow(yield* tryRenew(renewed.access_token));
    yield* TestClock.adjust("1 hour");
    for (const token of [first, renewed, late]) {
      expect(yield* tryRenew(token.access_token)).toEqual(Option.none());
    }

    // Revoking the device ends a session that had expired but could still renew.
    const again = yield* connect();
    yield* auth.revokeConnectDevice(DEVICE);
    expect(yield* tryRenew(again.access_token)).toEqual(Option.none());
  }).pipe(Effect.provide(layer));
});

it.effect("a socket outlives its token through a renewal and closes without one", () => {
  const { layer } = makeHost();
  return Effect.gen(function* () {
    const { sessions, connect, tryRenew } = yield* setUp;
    const first = yield* connect();
    const { sessionId } = yield* sessions.verify(first.access_token);
    let open = true;
    yield* sessions
      .awaitInvalidation(sessionId, DEVICE)
      .pipe(Effect.andThen(Effect.sync(() => void (open = false))), Effect.forkScoped);
    yield* TestClock.adjust("40 minutes");
    yield* connect();
    yield* TestClock.adjust("5 minutes");
    yield* tryRenew(first.access_token);
    yield* TestClock.adjust("45 minutes");
    expect(open).toBe(true);
    yield* TestClock.adjust("20 minutes");
    expect(open).toBe(false);
  }).pipe(Effect.scoped, Effect.provide(layer));
});

it.effect("asks for everything the relay would", () => {
  const { world, layer } = makeHost();
  return Effect.gen(function* () {
    const { auth, sessions, secrets, connect, tryRenew } = yield* setUp;
    const { access_token } = yield* connect();
    const refuses = (reason: string, token = access_token, key = DEVICE) =>
      tryRenew(token, key).pipe(
        Effect.map((result) => expect(result, reason).toEqual(Option.none())),
      );

    for (const answer of [200, 401] as const) {
      world.relay = answer;
      yield* refuses(`the relay answers ${answer}`);
    }
    const hangs = yield* Deferred.make<void>();
    world.relay = { hangs };
    const waiting = yield* Effect.forkChild(tryRenew(access_token));
    yield* Deferred.await(hangs);
    yield* TestClock.adjust("4 seconds");
    expect(Option.isSome(yield* Fiber.join(waiting))).toBe(true);
    world.relay = 504;

    world.tunnelConnections = 0;
    yield* refuses("removing the machine from the account deleted its tunnel");
    world.tunnelConnections = 4;

    yield* secrets.set(RELAY_URL_SECRET, bytes(""));
    yield* refuses("no relay to be out");
    yield* secrets.set(RELAY_URL_SECRET, bytes("https://relay.example.test"));

    const live = world.signIn;
    world.signIn = null;
    yield* refuses("signed out");
    world.signIn = { accountId: "user-2", signInId: "sign-in-1" };
    yield* refuses("another account");
    world.signIn = { accountId: "user-1", signInId: "sign-in-2" };
    yield* refuses("another device's sign-in to the same account");
    world.signIn = live;

    yield* secrets.set(CLOUD_LINK_REVOKED, bytes("true"));
    yield* refuses("the relay refused this machine's link");
    yield* secrets.remove(CLOUD_LINK_REVOKED);
    yield* secrets.remove(CLOUD_LINKED_USER_ID);
    yield* refuses("not linked");
    yield* secrets.set(CLOUD_LINKED_USER_ID, bytes("user-1"));

    world.outbound = 0;
    yield* refuses("another device's key", access_token, "other-key");
    yield* refuses("not a session", "garbage");
    yield* refuses("a client from before this", (yield* connect("")).access_token);
    expect(world.outbound, "strangers can't make this host call out").toBe(0);

    const { sessionId } = yield* sessions.verify(access_token);
    world.meanwhile = auth.revokeSession(sessionId).pipe(Effect.ignore);
    yield* refuses("revoked while the checks ran");
    world.meanwhile = Effect.void;

    const last = (yield* connect()).access_token;
    let looks = 0;
    world.onTunnelCheck = Effect.suspend(() =>
      (looks += 1) === 2 ? auth.revokeConnectDevice(DEVICE).pipe(Effect.ignore) : Effect.void,
    );
    yield* refuses("revoked during the very last check", last);
    expect(looks).toBe(2);
  }).pipe(Effect.provide(layer));
});

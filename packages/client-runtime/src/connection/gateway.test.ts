import { EnvironmentId, ORCHESTRATION_PROTOCOL_VERSION } from "@t3tools/contracts";
import { assert, beforeEach, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";

import * as ClientCapabilities from "../platform/capabilities.ts";
import * as Persistence from "../platform/persistence.ts";
import * as ManagedRelay from "../relay/managedRelay.ts";
import * as RpcHttp from "../rpc/http.ts";
import {
  BearerConnectionCredential,
  BearerConnectionProfile,
  BearerConnectionRegistration,
  type ConnectionProfile,
  type ConnectionRegistration,
} from "./catalog.ts";
import * as Connectivity from "./connectivity.ts";
import * as ConnectionCredentialStore from "./credentialStore.ts";
import * as ConnectionDriver from "./driver.ts";
import {
  GatewayAccess,
  gatewayFetch,
  type GatewayPlatform,
  gatewayProfileIdFor,
  gatewayRecovery,
  normalizeGatewayOrigin,
  sweepGatewayProfiles,
} from "./gateway.ts";
import { BearerConnectionTarget } from "./model.ts";
import * as Onboarding from "./onboarding.ts";
import * as ConnectionProfileStore from "./profileStore.ts";
import * as EnvironmentRegistry from "./registry.ts";
import { connectionRoutes } from "./routes.ts";
import * as ConnectionWakeups from "./wakeups.ts";

const ENVIRONMENT_ID = EnvironmentId.make("environment-box");
const RESUME_UNTIL = 12 * 60 * 60 * 1_000;

/**
 * A machine behind a company gateway. A profile that has not been through `present` gets the
 * gateway's redirect to its login in place of every answer.
 */
function makeGateway(options?: {
  readonly proxySignIn?: { readonly version: number; readonly mode: string };
  readonly signIn?: "returned" | "cancelled";
  /** An older server that can still be updated from this client. */
  readonly outdated?: boolean;
}) {
  const signedIn = new Map<string, boolean>();
  const requests: Array<{
    readonly profileId: string;
    readonly path: string;
    readonly headers: Headers;
    readonly body: string;
  }> = [];
  const discards = new Map<string, () => void>();
  let principalId = "principal-alice";
  let sessions = 0;
  const listings: Array<() => void> = [];
  let heldListing: Promise<void> | undefined;
  let heldBegin: Promise<void> | undefined;
  let listed = 0;
  let opened = 0;

  const answer = (path: string): Response => {
    if (path === "/.well-known/t3/environment") {
      return Response.json({
        environmentId: ENVIRONMENT_ID,
        label: "Dev box",
        platform: { os: "linux", arch: "x64" },
        serverVersion: "0.0.0-test",
        orchestrationProtocolVersion:
          options?.outdated === true ? 1 : ORCHESTRATION_PROTOCOL_VERSION,
        capabilities: {
          repositoryIdentity: true,
          ...(options?.outdated === true ? { serverSelfUpdate: "respawn" } : {}),
          ...(options?.proxySignIn === undefined ? {} : { proxySignIn: options.proxySignIn }),
        },
      });
    }
    const token = {
      issued_token_type: "urn:ietf:params:oauth:token-type:access_token",
      scope: "orchestration:read",
    };
    if (path === "/api/auth/proxy-session/revoke") return new Response(null, { status: 204 });
    if (path === "/api/auth/proxy-session") {
      sessions += 1;
      return Response.json({
        ...token,
        access_token: sessions === 1 ? "proxy-token" : `proxy-token-${sessions}`,
        token_type: "DPoP",
        expires_in: 300,
        sessionId: `session-${sessions}`,
        principalId,
        resumeUntil: DateTime.formatIso(DateTime.makeUnsafe(RESUME_UNTIL)),
      });
    }
    if (path === "/oauth/token") {
      return Response.json({
        ...token,
        access_token: "paired-token",
        token_type: "Bearer",
        expires_in: 3_600,
      });
    }
    return new Response(null, { status: 404 });
  };

  const platform: GatewayPlatform = {
    begin: async () => {
      opened += 1;
      const profileId = `profile-${opened}`;
      signedIn.set(profileId, false);
      // The platform knows the profile from here; the caller only once this resolves.
      await heldBegin;
      return profileId;
    },
    present: async (profileId) => {
      if (!signedIn.has(profileId)) throw new Error("That profile does not exist.");
      const outcome = options?.signIn ?? "returned";
      if (outcome === "returned") signedIn.set(profileId, true);
      return outcome;
    },
    discard: async (profileId) => {
      signedIn.delete(profileId);
      discards.get(profileId)?.();
    },
    list: async () => {
      listed += 1;
      listings.splice(0).forEach((started) => started());
      await heldListing;
      return [...signedIn.keys()];
    },
    fetch: async (profileId, input, init = {}) => {
      const path = new URL(input instanceof Request ? input.url : input).pathname;
      requests.push({
        profileId,
        path,
        headers: new Headers(init.headers),
        body:
          init.body instanceof Uint8Array
            ? new TextDecoder().decode(init.body)
            : String(init.body ?? ""),
      });
      return signedIn.get(profileId) === true
        ? answer(path)
        : new Response(null, {
            status: 302,
            headers: { location: "https://login.corp.example/authorize" },
          });
    },
    openWebSocket: () => {
      throw new Error("No socket is opened here.");
    },
  };

  return {
    platform,
    requests,
    profiles: () => [...signedIn.keys()],
    /** The gateway's own sign-in ends, as it does after hours or a company sign-out. */
    endSignIn: (profileId: string) => void signedIn.set(profileId, false),
    /** Who the gateway signs in from now on. */
    signInAs: (person: string) => void (principalId = person),
    /** Makes the next profile take a while to come back from the platform. */
    holdBegin: () => {
      let release = () => {};
      heldBegin = new Promise<void>((resolve) => (release = resolve));
      return () => {
        heldBegin = undefined;
        release();
      };
    },
    /** Makes the next listing wait, as one that is out to the platform does. */
    holdListing: () => {
      let release = () => {};
      heldListing = new Promise<void>((resolve) => (release = resolve));
      return () => {
        heldListing = undefined;
        release();
      };
    },
    /** Resolves when a listing after the ones so far has started. */
    nextListing: () => new Promise<void>((resolve) => listings.push(resolve)),
    listings: () => listed,
    /** A profile a sign-in left behind before the app last quit. */
    leaveBehind: (profileId: string) => void signedIn.set(profileId, true),
    discarded: (profileId: string) =>
      new Promise<void>((resolve) => discards.set(profileId, resolve)),
  };
}

/** Profiles written apart from their route, as a sign-out's mark is. Reset by each test that reads it. */
const storedProfiles: Array<ConnectionProfile> = [];

function layerOnboarding(
  gateway: ReturnType<typeof makeGateway>,
  saved: Array<ConnectionRegistration> = [],
  cleared: Array<EnvironmentId> = [],
  /** Whether this device can clear what it stored, as it cannot with a failing disk. */
  canClear: () => boolean = () => true,
) {
  const layerCredentials = ConnectionCredentialStore.layerMemory();
  const dependencies = Layer.mergeAll(
    Layer.succeed(GatewayAccess, Option.some(gateway.platform)),
    Layer.succeed(
      ClientCapabilities.ClientPresentation,
      ClientCapabilities.ClientPresentation.of({
        metadata: { label: "T3 Code Test", deviceType: "desktop", os: "Test OS" },
      }),
    ),
    // Nothing may go around the profile, so the ordinary network refuses everything.
    RpcHttp.layerRemoteHttpClient(() => Promise.reject(new Error("Went around the gateway."))),
    Layer.mock(ManagedRelay.ManagedRelayDpopSigner)({
      createProof: (input) => Effect.succeed(`proof ${input.method} ${input.url}`),
    }),
    Layer.mock(Persistence.ConnectionTargetStore)({
      list: Effect.succeed([]),
      listDisabled: Effect.succeed([]),
      listPinned: Effect.succeed([]),
    }),
    // As a platform's store does, a saved route's credential lands in the credential store.
    Layer.effect(
      Persistence.ConnectionRegistrationStore,
      Effect.map(ConnectionCredentialStore.ConnectionCredentialStore, (credentials) =>
        Persistence.ConnectionRegistrationStore.of({
          register: (registration) =>
            Effect.sync(() => void saved.push(registration)).pipe(
              Effect.andThen(
                registration._tag === "RelayConnectionRegistration"
                  ? Effect.void
                  : credentials
                      .put(registration.target.connectionId, registration.credential)
                      .pipe(Effect.orDie),
              ),
            ),
          setRoutes: () => Effect.void,
          remove: () => Effect.void,
          setEnabled: () => Effect.void,
          forgetRemoved: Effect.void,
          setPinned: () => Effect.void,
        }),
      ),
    ).pipe(Layer.provide(layerCredentials)),
    layerCredentials,
    Layer.mock(Persistence.EnvironmentCacheStore)({
      clear: (environmentId) =>
        canClear()
          ? Effect.sync(() => void cleared.push(environmentId))
          : Effect.fail(
              new Persistence.ConnectionPersistenceError({
                operation: "clear-environment",
                message: "disk full",
              }),
            ),
    }),
    Layer.mock(ConnectionProfileStore.ConnectionProfileStore)({
      put: (profile) => Effect.sync(() => void storedProfiles.push(profile)),
    }),
    Layer.mock(ClientCapabilities.SshEnvironmentGateway)({}),
    Layer.succeed(
      Connectivity.Connectivity,
      Connectivity.Connectivity.of({ status: Effect.succeed("online"), changes: Stream.never }),
    ),
    Layer.mock(ConnectionDriver.ConnectionDriver)({ connect: () => Effect.never }),
    Layer.succeed(
      ConnectionWakeups.ConnectionWakeups,
      ConnectionWakeups.ConnectionWakeups.of({ changes: Stream.never }),
    ),
  );
  return Onboarding.layer.pipe(
    Layer.provideMerge(EnvironmentRegistry.layer.pipe(Layer.provideMerge(dependencies))),
  );
}

/** How the one saved route passes its gateway, and the credential saved with it. */
const savedRoute = ([registration]: ReadonlyArray<ConnectionRegistration>) =>
  registration?._tag === "BearerConnectionRegistration"
    ? { gateway: registration.profile.gateway, credential: { ...registration.credential } }
    : undefined;

const begin = (host = "box.corp.example") =>
  Effect.flatMap(Onboarding.ConnectionOnboarding, (onboarding) =>
    onboarding.beginGateway({ host }),
  );

describe("signing in through a company gateway", () => {
  let cleared: Array<EnvironmentId> = [];
  beforeEach(() => {
    cleared = [];
    storedProfiles.length = 0;
  });

  it.effect("gets a session for the signed-in person, with no pairing code", () => {
    const gateway = makeGateway({ proxySignIn: { version: 1, mode: "optional" } });
    const saved: Array<ConnectionRegistration> = [];
    return Effect.gen(function* () {
      const onboarding = yield* Onboarding.ConnectionOnboarding;
      const signIn = Option.getOrThrow(yield* begin());
      assert.deepStrictEqual(
        [
          signIn.environmentId,
          signIn.label,
          signIn.proxySignIn,
          signIn.httpBaseUrl,
          signIn.signedIn,
        ],
        [ENVIRONMENT_ID, "Dev box", "optional", "https://box.corp.example/", true],
      );
      // Reaching the machine saved nothing and sent no T3 credential.
      assert.deepStrictEqual(saved, []);
      assert.deepStrictEqual(
        gateway.requests.map((request) => request.path),
        ["/.well-known/t3/environment", "/.well-known/t3/environment"],
      );

      assert.deepStrictEqual(
        yield* onboarding.completeGateway(signIn, { kind: "proxy" }),
        Option.some(ENVIRONMENT_ID),
      );
      const request = gateway.requests.at(-1)!;
      assert.strictEqual(request.path, "/api/auth/proxy-session");
      assert.strictEqual(
        request.headers.get("dpop"),
        "proof POST https://box.corp.example/api/auth/proxy-session",
      );
      assert.strictEqual(request.headers.has("authorization"), false);
      assert.strictEqual(JSON.parse(request.body).environmentId, ENVIRONMENT_ID);

      assert.deepStrictEqual(savedRoute(saved), {
        gateway: { profileId: signIn.profileId, grant: "proxy" },
        credential: {
          _tag: "ProxyConnectionCredential",
          accessToken: "proxy-token",
          expiresAtEpochMs: 300_000,
          // A five-minute lease renews with a minute left.
          renewAtEpochMs: 240_000,
          resumeUntilEpochMs: RESUME_UNTIL,
          sessionId: "session-1",
          principalId: "principal-alice",
        },
      });

      // From here every request and socket to that host rides the profile, and no other does.
      assert.strictEqual(gatewayProfileIdFor("wss://box.corp.example/ws"), signIn.profileId);
      assert.strictEqual(gatewayProfileIdFor("https://other.corp.example/"), undefined);
      assert.strictEqual(gatewayProfileIdFor("http://box.corp.example/"), undefined);
      const routed = yield* Effect.promise(() =>
        gatewayFetch(gateway.platform, () => Promise.reject(new Error("direct")))(
          "https://box.corp.example/api/assets/a.png",
        ),
      );
      assert.strictEqual(routed.status, 404);
      assert.strictEqual(gateway.requests.at(-1)?.profileId, signIn.profileId);
    }).pipe(Effect.provide(layerOnboarding(gateway, saved)));
  });

  it.effect("pairs with a code where the machine does not trust its gateway", () => {
    const gateway = makeGateway();
    const saved: Array<ConnectionRegistration> = [];
    return Effect.gen(function* () {
      const onboarding = yield* Onboarding.ConnectionOnboarding;
      const signIn = Option.getOrThrow(yield* begin("https://box.corp.example"));
      assert.strictEqual(signIn.proxySignIn, "none");

      const refused = yield* onboarding
        .completeGateway(signIn, { kind: "proxy" })
        .pipe(Effect.flip);
      assert.strictEqual(refused._tag, "ConnectionBlockedError");

      yield* onboarding.completeGateway(signIn, { kind: "pairing", pairingCode: "ABC-123" });
      const exchange = gateway.requests.at(-1)!;
      assert.strictEqual(exchange.path, "/oauth/token");
      assert.strictEqual(new URLSearchParams(exchange.body).get("subject_token"), "ABC-123");
      assert.deepStrictEqual(savedRoute(saved), {
        gateway: { profileId: signIn.profileId, grant: "pairing" },
        credential: { _tag: "BearerConnectionCredential", token: "paired-token" },
      });

      // A lapsed company sign-in is resumed in place. A pairing the host ended, or a host
      // that now wants the company's identity, takes a new T3 session: setup again.
      const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
      const entry = (yield* SubscriptionRef.get(registry.entries)).get(ENVIRONMENT_ID)!;
      const offered = (
        failureCause: "gateway_sign_in_required" | "session_revoked" | "proxy_required",
      ) => {
        const recovery = gatewayRecovery(entry, { phase: "error", failureCause });
        return recovery === null ? null : `${recovery.action} by ${recovery.through}`;
      };
      assert.deepStrictEqual(
        [
          offered("gateway_sign_in_required"),
          offered("session_revoked"),
          offered("proxy_required"),
        ],
        ["sign-in-again by resume", "pair-again by setup", "sign-in-again by setup"],
      );
      assert.isNull(gatewayRecovery(entry, { phase: "error", failureCause: "timeout" }));
      assert.isNull(
        gatewayRecovery(entry, { phase: "connected", failureCause: "session_revoked" }),
      );
    }).pipe(Effect.provide(layerOnboarding(gateway, saved)));
  });

  it.effect("sends no pairing code where sign-in is required or newer than this build", () => {
    const required = makeGateway({ proxySignIn: { version: 1, mode: "required" } });
    const newer = makeGateway({ proxySignIn: { version: 2, mode: "optional" } });
    const attempt = (gateway: ReturnType<typeof makeGateway>) =>
      Effect.gen(function* () {
        const onboarding = yield* Onboarding.ConnectionOnboarding;
        const signIn = Option.getOrThrow(yield* begin());
        const refused = yield* onboarding
          .completeGateway(signIn, { kind: "pairing", pairingCode: "ABC-123" })
          .pipe(Effect.flip);
        assert.deepStrictEqual(
          gateway.requests.filter((request) => request.path !== "/.well-known/t3/environment"),
          [],
        );
        return [signIn.proxySignIn, refused._tag === "ConnectionBlockedError" && refused.reason];
      }).pipe(Effect.provide(layerOnboarding(gateway)));
    return Effect.gen(function* () {
      assert.deepStrictEqual(yield* attempt(required), ["required", "permission"]);
      assert.deepStrictEqual(yield* attempt(newer), ["update-needed", "unsupported"]);
    });
  });

  it.effect(
    "leaves nothing behind when a sign-in is closed, cancelled or reaches another machine",
    () => {
      const closed = makeGateway({ signIn: "cancelled" });
      const reached = makeGateway();
      return Effect.gen(function* () {
        assert.deepStrictEqual(
          yield* begin().pipe(Effect.provide(layerOnboarding(closed))),
          Option.none(),
        );
        assert.deepStrictEqual(closed.profiles(), []);

        yield* Effect.gen(function* () {
          const onboarding = yield* Onboarding.ConnectionOnboarding;
          const elsewhere = yield* onboarding
            .beginGateway({
              host: "box.corp.example",
              expectedEnvironmentId: EnvironmentId.make("environment-other"),
            })
            .pipe(Effect.flip);
          assert.strictEqual(elsewhere._tag, "ConnectionBlockedError");
          assert.deepStrictEqual(reached.profiles(), []);

          const signIn = Option.getOrThrow(yield* begin());
          yield* onboarding.cancelGateway(signIn);
          assert.deepStrictEqual(reached.profiles(), []);
          assert.strictEqual(gatewayProfileIdFor("https://box.corp.example/"), undefined);
        }).pipe(Effect.provide(layerOnboarding(reached)));
      });
    },
  );

  it.effect("deletes the profiles no saved route owns", () => {
    const gateway = makeGateway({ proxySignIn: { version: 1, mode: "optional" } });
    return Effect.gen(function* () {
      const onboarding = yield* Onboarding.ConnectionOnboarding;
      const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
      // One sign-in still under way, one saved, and one left behind when the app last quit.
      const underWay = Option.getOrThrow(yield* begin("other.corp.example"));
      const signIn = Option.getOrThrow(yield* begin());
      yield* onboarding.completeGateway(signIn, { kind: "proxy" });
      gateway.leaveBehind("profile-interrupted");

      const interrupted = gateway.discarded("profile-interrupted");
      yield* sweepGatewayProfiles(registry.entries).pipe(Effect.forkScoped);
      yield* Effect.promise(() => interrupted);
      assert.deepStrictEqual(gateway.profiles(), [underWay.profileId, signIn.profileId]);

      // Removing the machine removes the sign-in it was reached with.
      const removed = gateway.discarded(signIn.profileId);
      yield* registry.remove(ENVIRONMENT_ID);
      yield* Effect.promise(() => removed);
      assert.deepStrictEqual(gateway.profiles(), [underWay.profileId]);
      assert.deepStrictEqual(yield* SubscriptionRef.get(registry.entries), new Map());
    }).pipe(Effect.provide(layerOnboarding(gateway)));
  });

  it.effect("keeps a sign-in that completes while the profiles are being listed", () => {
    const gateway = makeGateway({ proxySignIn: { version: 1, mode: "optional" } });
    return Effect.gen(function* () {
      const onboarding = yield* Onboarding.ConnectionOnboarding;
      const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
      const signIn = Option.getOrThrow(yield* begin());

      // The sweep's listing is out to the platform when the sign-in is saved.
      const release = gateway.holdListing();
      const out = gateway.nextListing();
      yield* sweepGatewayProfiles(registry.entries).pipe(Effect.forkScoped);
      yield* Effect.promise(() => out);
      yield* onboarding.completeGateway(signIn, { kind: "proxy" });
      // The save is a change of its own, so a second listing follows the held one.
      const settled = gateway.nextListing();
      release();
      yield* Effect.promise(() => settled);
      assert.deepStrictEqual(gateway.profiles(), [signIn.profileId]);
    }).pipe(Effect.provide(layerOnboarding(gateway)));
  });

  it.effect("sends no code to a new address that claims a saved machine, updatable or not", () => {
    const gateway = makeGateway({ outdated: true });
    return Effect.gen(function* () {
      const onboarding = yield* Onboarding.ConnectionOnboarding;
      const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
      // The machine is already saved, from another address.
      yield* registry.register(
        new BearerConnectionRegistration({
          target: new BearerConnectionTarget({
            environmentId: ENVIRONMENT_ID,
            label: "Dev box",
            connectionId: "bearer-lan",
          }),
          profile: new BearerConnectionProfile({
            connectionId: "bearer-lan",
            environmentId: ENVIRONMENT_ID,
            label: "Dev box",
            httpBaseUrl: "http://192.168.1.10:3773/",
            wsBaseUrl: "ws://192.168.1.10:3773/",
          }),
          credential: new BearerConnectionCredential({ token: "paired-token" }),
        }),
      );

      const refused = yield* onboarding
        .beginGateway({ host: "box.corp.example" })
        .pipe(Effect.flip);
      assert.strictEqual(refused._tag, "ConnectionBlockedError");
      assert.deepStrictEqual(gateway.profiles(), []);
      // Named as the saved machine, the same outdated server is reached and can be updated.
      const signIn = Option.getOrThrow(
        yield* onboarding.beginGateway({
          host: "box.corp.example",
          expectedEnvironmentId: ENVIRONMENT_ID,
        }),
      );
      assert.strictEqual(signIn.environmentId, ENVIRONMENT_ID);
    }).pipe(Effect.provide(layerOnboarding(gateway)));
  });

  it.effect("signs in again in the same profile, and never as someone else unasked", () => {
    const gateway = makeGateway({ proxySignIn: { version: 1, mode: "optional" } });
    return Effect.gen(function* () {
      const onboarding = yield* Onboarding.ConnectionOnboarding;
      const credentials = yield* ConnectionCredentialStore.ConnectionCredentialStore;
      const signIn = Option.getOrThrow(yield* begin());
      yield* onboarding.completeGateway(signIn, { kind: "proxy" });
      const savedSession = Effect.map(
        credentials.get("bearer:environment-box:https://box.corp.example"),
        (saved) => {
          const credential = Option.getOrThrow(saved);
          return credential._tag === "ProxyConnectionCredential"
            ? [credential.accessToken, credential.principalId]
            : [];
        },
      );

      // The company sign-in lapsed. Signing in again keeps the profile and the person.
      gateway.endSignIn(signIn.profileId);
      assert.strictEqual(
        yield* onboarding.resumeGateway({ environmentId: ENVIRONMENT_ID }),
        "resumed",
      );
      assert.deepStrictEqual(yield* savedSession, ["proxy-token-2", "principal-alice"]);
      assert.deepStrictEqual(gateway.profiles(), [signIn.profileId]);

      // The gateway now signs in someone else. Nobody asked to become them: nothing is
      // saved, and the session the host issued for them is ended.
      gateway.endSignIn(signIn.profileId);
      gateway.signInAs("principal-bob");
      assert.strictEqual(
        yield* onboarding.resumeGateway({ environmentId: ENVIRONMENT_ID }),
        "another-account",
      );
      assert.deepStrictEqual(yield* savedSession, ["proxy-token-2", "principal-alice"]);
      const revoke = gateway.requests.at(-1)!;
      assert.deepStrictEqual(
        [revoke.path, revoke.headers.get("authorization")],
        ["/api/auth/proxy-session/revoke", "DPoP proxy-token-3"],
      );
      assert.deepStrictEqual(cleared, []);

      // Agreed to: what the last person left on this device goes before the next session.
      assert.strictEqual(
        yield* onboarding.resumeGateway({
          environmentId: ENVIRONMENT_ID,
          acceptAnotherAccount: true,
        }),
        "resumed",
      );
      assert.deepStrictEqual(yield* savedSession, ["proxy-token-4", "principal-bob"]);
      assert.deepStrictEqual(cleared, [ENVIRONMENT_ID]);
      // The last person's session was stopped for the clearing, and the machine is on again.
      const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
      assert.isTrue((yield* SubscriptionRef.get(registry.entries)).get(ENVIRONMENT_ID)?.enabled);
    }).pipe(Effect.provide(layerOnboarding(gateway, [], cleared)));
  });

  it.effect("signs out: the route goes off, and its sign-in, session and cached data go", () => {
    const gateway = makeGateway({ proxySignIn: { version: 1, mode: "optional" } });
    return Effect.gen(function* () {
      const onboarding = yield* Onboarding.ConnectionOnboarding;
      const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
      const credentials = yield* ConnectionCredentialStore.ConnectionCredentialStore;
      const signIn = Option.getOrThrow(yield* begin());
      yield* onboarding.completeGateway(signIn, { kind: "proxy" });

      assert.deepStrictEqual(yield* onboarding.signOutGateway(ENVIRONMENT_ID), {
        revoked: true,
        signInRemoved: true,
      });
      const revoke = gateway.requests.at(-1)!;
      assert.deepStrictEqual(
        [revoke.path, revoke.headers.get("authorization"), revoke.profileId],
        ["/api/auth/proxy-session/revoke", "DPoP proxy-token", signIn.profileId],
      );
      assert.deepStrictEqual(gateway.profiles(), []);
      assert.deepStrictEqual(
        yield* credentials.get("bearer:environment-box:https://box.corp.example"),
        Option.none(),
      );
      assert.deepStrictEqual(cleared, [ENVIRONMENT_ID]);
      // The address stays saved, switched off, and says what brings it back.
      const entry = Effect.map(SubscriptionRef.get(registry.entries), (entries) =>
        entries.get(ENVIRONMENT_ID)!,
      );
      const off = yield* entry;
      assert.strictEqual(off.enabled, false);
      // The mark is on the saved profile, so the next launch knows it too.
      assert.deepStrictEqual(
        storedProfiles.map((profile) =>
          profile._tag === "BearerConnectionProfile" ? profile.gateway : undefined,
        ),
        [{ profileId: signIn.profileId, grant: "proxy", signedOut: true }],
      );
      assert.deepStrictEqual(gatewayRecovery(off, { phase: "available" }), {
        action: "sign-in",
        through: "setup",
        httpBaseUrl: "https://box.corp.example/",
      });

      // Signing in is setup again for the saved machine: a new sign-in, and the route is on.
      const again = Option.getOrThrow(
        yield* onboarding.beginGateway({
          host: "box.corp.example",
          expectedEnvironmentId: ENVIRONMENT_ID,
        }),
      );
      yield* onboarding.completeGateway(again, { kind: "proxy" });
      const on = yield* entry;
      assert.deepStrictEqual(
        [on.enabled, gatewayRecovery(on, { phase: "available" }), gateway.profiles()],
        [true, null, [again.profileId]],
      );
    }).pipe(Effect.provide(layerOnboarding(gateway, [], cleared)));
  });

  it.effect("clears the last person's data when setup signs in someone else", () => {
    const gateway = makeGateway({ proxySignIn: { version: 1, mode: "optional" } });
    return Effect.gen(function* () {
      const onboarding = yield* Onboarding.ConnectionOnboarding;
      const credentials = yield* ConnectionCredentialStore.ConnectionCredentialStore;
      yield* onboarding.completeGateway(Option.getOrThrow(yield* begin()), { kind: "proxy" });
      const setUpAgain = (host: string, grant: Onboarding.GatewayGrant, accept: boolean) =>
        Effect.gen(function* () {
          const signIn = Option.getOrThrow(
            yield* onboarding.beginGateway({ host, expectedEnvironmentId: ENVIRONMENT_ID }),
          );
          return yield* onboarding.completeGateway(signIn, grant, {
            acceptAnotherAccount: accept,
          });
        });
      const savedPerson = Effect.map(
        credentials.get("bearer:environment-box:https://box.corp.example"),
        (saved) => {
          const credential = Option.getOrThrow(saved);
          return credential._tag === "ProxyConnectionCredential" ? credential.principalId : null;
        },
      );

      // The same person again: nothing of theirs is cleared, and nothing is asked.
      assert.isTrue(Option.isSome(yield* setUpAgain("box.corp.example", { kind: "proxy" }, false)));
      assert.deepStrictEqual(cleared, []);

      // Someone else, and nobody has agreed to take the machine over: nothing is saved or
      // cleared, and the session the host issued for them is ended.
      gateway.signInAs("principal-bob");
      assert.isTrue(Option.isNone(yield* setUpAgain("box.corp.example", { kind: "proxy" }, false)));
      assert.strictEqual(gateway.requests.at(-1)?.path, "/api/auth/proxy-session/revoke");
      assert.deepStrictEqual([cleared, yield* savedPerson], [[], "principal-alice"]);

      // Agreed to: the last person's data is cleared, and the session saved is the new one's.
      assert.isTrue(Option.isSome(yield* setUpAgain("box.corp.example", { kind: "proxy" }, true)));
      assert.deepStrictEqual([cleared, yield* savedPerson], [[ENVIRONMENT_ID], "principal-bob"]);

      // Someone else again, over another address of the same machine. One machine, one
      // person: the last one's data is cleared and the route that signs in as them goes.
      gateway.signInAs("principal-carol");
      yield* setUpAgain("box-b.corp.example", { kind: "proxy" }, true);
      // Cleared for the hand-over, and again as the last person's only route is removed.
      assert.deepStrictEqual(cleared, [ENVIRONMENT_ID, ENVIRONMENT_ID, ENVIRONMENT_ID]);
      const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
      const entry = (yield* SubscriptionRef.get(registry.entries)).get(ENVIRONMENT_ID)!;
      assert.deepStrictEqual(
        connectionRoutes(entry).map((route) =>
          Option.match(route.profile, {
            onNone: () => null,
            onSome: (profile) =>
              profile._tag === "BearerConnectionProfile" ? profile.httpBaseUrl : null,
          }),
        ),
        ["https://box-b.corp.example/"],
      );
      assert.isTrue(entry.enabled);

      // A pairing code in a signed-in route's place names nobody, so it is a hand-over too.
      // It is asked before the code is sent, since sending it spends it.
      const clearedBefore = cleared.length;
      const code = { kind: "pairing", pairingCode: "ABC-123" } as const;
      assert.isTrue(Option.isNone(yield* setUpAgain("box-b.corp.example", code, false)));
      assert.notStrictEqual(gateway.requests.at(-1)?.path, "/oauth/token");
      assert.strictEqual(cleared.length, clearedBefore);
      yield* setUpAgain("box-b.corp.example", code, true);
      assert.isAbove(cleared.length, clearedBefore);
      assert.strictEqual(
        Option.getOrThrow(
          yield* credentials.get("bearer:environment-box:https://box-b.corp.example"),
        )._tag,
        "BearerConnectionCredential",
      );
    }).pipe(Effect.provide(layerOnboarding(gateway, [], cleared)));
  });

  it.effect("signs out of every address the machine is signed in on", () => {
    const gateway = makeGateway({ proxySignIn: { version: 1, mode: "optional" } });
    return Effect.gen(function* () {
      const onboarding = yield* Onboarding.ConnectionOnboarding;
      const credentials = yield* ConnectionCredentialStore.ConnectionCredentialStore;
      const first = Option.getOrThrow(yield* begin());
      yield* onboarding.completeGateway(first, { kind: "proxy" });
      // The same person over a second address: both routes stay.
      const second = Option.getOrThrow(
        yield* onboarding.beginGateway({
          host: "box-b.corp.example",
          expectedEnvironmentId: ENVIRONMENT_ID,
        }),
      );
      yield* onboarding.completeGateway(second, { kind: "proxy" });
      assert.deepStrictEqual(gateway.profiles(), [first.profileId, second.profileId]);

      const before = gateway.requests.length;
      assert.deepStrictEqual(yield* onboarding.signOutGateway(ENVIRONMENT_ID), {
        revoked: true,
        signInRemoved: true,
      });
      // Each session is ended through its own sign-in.
      const revokes = gateway.requests.slice(before);
      assert.deepStrictEqual(
        revokes.map((request) => request.path),
        ["/api/auth/proxy-session/revoke", "/api/auth/proxy-session/revoke"],
      );
      assert.sameMembers(
        revokes.map((request) => request.profileId),
        [first.profileId, second.profileId],
      );
      assert.deepStrictEqual(gateway.profiles(), []);
      assert.deepStrictEqual(
        [
          yield* credentials.get("bearer:environment-box:https://box.corp.example"),
          yield* credentials.get("bearer:environment-box:https://box-b.corp.example"),
        ],
        [Option.none(), Option.none()],
      );
    }).pipe(Effect.provide(layerOnboarding(gateway)));
  });

  it.effect(
    "leaves no profile behind when setup is closed while one is still being created",
    () => {
      const gateway = makeGateway({ proxySignIn: { version: 1, mode: "optional" } });
      return Effect.gen(function* () {
        const release = gateway.holdBegin();
        const opening = yield* begin().pipe(Effect.forkScoped({ startImmediately: true }));
        // Closed now. The platform is still creating the profile and will hand back its id.
        const closing = yield* Fiber.interrupt(opening).pipe(
          Effect.forkScoped({ startImmediately: true }),
        );
        const discarded = gateway.discarded("profile-1");
        release();
        yield* Effect.promise(() => discarded);
        yield* Fiber.join(closing);
        assert.deepStrictEqual(gateway.profiles(), []);
      }).pipe(Effect.provide(layerOnboarding(gateway)));
    },
  );

  it.effect("signs out here even when the host cannot be told", () => {
    const gateway = makeGateway({ proxySignIn: { version: 1, mode: "optional" } });
    return Effect.gen(function* () {
      const onboarding = yield* Onboarding.ConnectionOnboarding;
      const signIn = Option.getOrThrow(yield* begin());
      yield* onboarding.completeGateway(signIn, { kind: "proxy" });
      // The gateway's sign-in is already gone, so the host never hears the request.
      gateway.endSignIn(signIn.profileId);
      assert.deepStrictEqual(yield* onboarding.signOutGateway(ENVIRONMENT_ID), {
        revoked: false,
        signInRemoved: true,
      });
      assert.deepStrictEqual(gateway.profiles(), []);
      // Signed out, the route has no sign-in left to resume: the machine is added again.
      const requests = gateway.requests.length;
      assert.strictEqual(
        yield* onboarding.resumeGateway({ environmentId: ENVIRONMENT_ID }),
        "signed-out",
      );
      assert.strictEqual(gateway.requests.length, requests);
    }).pipe(Effect.provide(layerOnboarding(gateway)));
  });

  it.effect("keeps the last person's data from the next one when it cannot be cleared", () => {
    const gateway = makeGateway({ proxySignIn: { version: 1, mode: "optional" } });
    let canClear = false;
    return Effect.gen(function* () {
      const onboarding = yield* Onboarding.ConnectionOnboarding;
      const credentials = yield* ConnectionCredentialStore.ConnectionCredentialStore;
      const signIn = Option.getOrThrow(yield* begin());
      yield* onboarding.completeGateway(signIn, { kind: "proxy" });
      const saved = credentials.get("bearer:environment-box:https://box.corp.example");
      const before = yield* saved;

      // Someone else signs in and is accepted, but the device cannot clear its cache: the
      // session issued for them is ended and the saved one stays as it was.
      gateway.endSignIn(signIn.profileId);
      gateway.signInAs("principal-bob");
      const refused = yield* onboarding
        .resumeGateway({ environmentId: ENVIRONMENT_ID, acceptAnotherAccount: true })
        .pipe(Effect.flip);
      assert.strictEqual(refused._tag, "ConnectionBlockedError");
      assert.strictEqual(gateway.requests.at(-1)?.path, "/api/auth/proxy-session/revoke");
      assert.deepStrictEqual(yield* saved, before);
      // Nothing changed hands, so the machine is back on for the person it belongs to.
      const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
      assert.isTrue((yield* SubscriptionRef.get(registry.entries)).get(ENVIRONMENT_ID)?.enabled);
      // One that was already off is left off by a hand-over that failed.
      yield* registry.setEnabled(ENVIRONMENT_ID, false);
      yield* onboarding
        .resumeGateway({ environmentId: ENVIRONMENT_ID, acceptAnotherAccount: true })
        .pipe(Effect.flip);
      assert.isFalse((yield* SubscriptionRef.get(registry.entries)).get(ENVIRONMENT_ID)?.enabled);

      // Nor does signing out go on to remove the sign-in: it fails whole and can be retried.
      assert.strictEqual(
        (yield* onboarding.signOutGateway(ENVIRONMENT_ID).pipe(Effect.flip))._tag,
        "ConnectionBlockedError",
      );
      assert.deepStrictEqual([yield* saved, gateway.profiles()], [before, [signIn.profileId]]);
      // A removal clears for itself afterwards, so it still gets to the host.
      assert.isTrue((yield* onboarding.signOutGateway(ENVIRONMENT_ID, { removing: true })).revoked);
      assert.deepStrictEqual(gateway.profiles(), []);
      canClear = true;
    }).pipe(Effect.provide(layerOnboarding(gateway, [], [], () => canClear)));
  });

  it.effect("sweeps nothing while a profile is opening, and catches up once it has", () => {
    const gateway = makeGateway({ proxySignIn: { version: 1, mode: "optional" } });
    return Effect.gen(function* () {
      const registry = yield* EnvironmentRegistry.EnvironmentRegistry;
      gateway.leaveBehind("profile-left");
      // The platform has the new profile, and this side does not know its id yet.
      const release = gateway.holdBegin();
      const opening = yield* begin().pipe(Effect.forkScoped({ startImmediately: true }));
      const first = gateway.nextListing();
      yield* sweepGatewayProfiles(registry.entries).pipe(Effect.forkScoped);
      yield* Effect.promise(() => first);

      // Only a sweep that saw the opening and held back lists again when it settles. One
      // that went ahead would have deleted the new profile, and its sign-in would fail.
      const second = gateway.nextListing();
      const left = gateway.discarded("profile-left");
      release();
      const signIn = Option.getOrThrow(yield* Fiber.join(opening));
      yield* Effect.promise(() => second);
      yield* Effect.promise(() => left);
      assert.deepStrictEqual(gateway.profiles(), [signIn.profileId]);
    }).pipe(Effect.provide(layerOnboarding(gateway)));
  });

  it("takes one HTTPS origin and nothing an address could smuggle to a login", () => {
    const accepted = (input: string) => Option.getOrNull(normalizeGatewayOrigin(input));
    assert.strictEqual(accepted(" box.corp.example "), "https://box.corp.example");
    assert.strictEqual(accepted("https://box.corp.example:8443/"), "https://box.corp.example:8443");
    for (const refused of [
      "",
      "http://box.corp.example",
      "https://user:secret@box.corp.example",
      "https://box.corp.example/pair",
      "https://box.corp.example/?token=ABC-123",
      "https://box.corp.example/#token=ABC-123",
    ]) {
      assert.strictEqual(accepted(refused), null, refused);
    }
  });
});

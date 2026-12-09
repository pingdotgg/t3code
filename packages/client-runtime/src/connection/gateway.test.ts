import { EnvironmentId, ORCHESTRATION_PROTOCOL_VERSION } from "@t3tools/contracts";
import { assert, describe, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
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
  normalizeGatewayOrigin,
  sweepGatewayProfiles,
} from "./gateway.ts";
import { BearerConnectionTarget } from "./model.ts";
import * as Onboarding from "./onboarding.ts";
import * as ConnectionProfileStore from "./profileStore.ts";
import * as EnvironmentRegistry from "./registry.ts";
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
  const listings: Array<() => void> = [];
  let heldListing: Promise<void> | undefined;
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
    if (path === "/api/auth/proxy-session") {
      return Response.json({
        ...token,
        access_token: "proxy-token",
        token_type: "DPoP",
        expires_in: 300,
        sessionId: "session-alice",
        principalId: "principal-alice",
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
      return profileId;
    },
    present: async (profileId) => {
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

function layerOnboarding(
  gateway: ReturnType<typeof makeGateway>,
  saved: Array<ConnectionRegistration> = [],
) {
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
    Layer.mock(Persistence.ConnectionRegistrationStore)({
      register: (registration) => Effect.sync(() => void saved.push(registration)),
      remove: () => Effect.void,
      setEnabled: () => Effect.void,
      setPinned: () => Effect.void,
    }),
    Layer.mock(Persistence.EnvironmentCacheStore)({ clear: () => Effect.void }),
    Layer.mock(ConnectionProfileStore.ConnectionProfileStore)({}),
    Layer.mock(ConnectionCredentialStore.ConnectionCredentialStore)({}),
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
  it.effect("gets a session for the signed-in person, with no pairing code", () => {
    const gateway = makeGateway({ proxySignIn: { version: 1, mode: "optional" } });
    const saved: Array<ConnectionRegistration> = [];
    return Effect.gen(function* () {
      const onboarding = yield* Onboarding.ConnectionOnboarding;
      const signIn = Option.getOrThrow(yield* begin());
      assert.deepStrictEqual(
        [signIn.environmentId, signIn.label, signIn.proxySignIn, signIn.httpBaseUrl],
        [ENVIRONMENT_ID, "Dev box", "optional", "https://box.corp.example/"],
      );
      // Reaching the machine saved nothing and sent no T3 credential.
      assert.deepStrictEqual(saved, []);
      assert.deepStrictEqual(
        gateway.requests.map((request) => request.path),
        ["/.well-known/t3/environment", "/.well-known/t3/environment"],
      );

      assert.strictEqual(
        yield* onboarding.completeGateway(signIn, { kind: "proxy" }),
        ENVIRONMENT_ID,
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
          sessionId: "session-alice",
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

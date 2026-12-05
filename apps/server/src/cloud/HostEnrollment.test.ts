import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import type { EnvironmentId } from "@t3tools/contracts";
import type { RelayHostRequestStatus } from "@t3tools/contracts/relay";
import { hostKeyThumbprint, hostRequestWords } from "@t3tools/shared/hostRequest";
import { decodeRelayJwt, RELAY_HOST_REQUEST_TYP, verifyRelayJwt } from "@t3tools/shared/relayJwt";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { HttpClient, HttpClientResponse } from "effect/http";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import {
  CLOUD_ENDPOINT_CONFIRMED_ORIGIN,
  CLOUD_ENDPOINT_RUNTIME_CONFIG,
  CLOUD_LINKED_USER_ID,
  CLOUD_MINT_PUBLIC_KEY,
  RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
} from "./config.ts";
import * as EnvironmentKeys from "./environmentKeys.ts";
import * as HostEnrollment from "./HostEnrollment.ts";

const RELAY = "https://relay.example.test";
const ENVIRONMENT_ID = "env-host-test" as EnvironmentId;
const REQUEST_ID = "hr_AAAAAAAAAAAAAAAAAAAAAA";
const INVITE = `t3inv_${"b".repeat(43)}`;

/** A relay that verifies each proof against the key in it and spends each `jti` once. */
function makeFakeRelay() {
  const state = {
    status: "pending" as RelayHostRequestStatus,
    relinkChallenge: false,
    created: [] as Array<Record<string, unknown>>,
    spent: new Set<string>(),
    requests: 0,
  };
  const client = HttpClient.make((request) =>
    Effect.gen(function* () {
      state.requests += 1;
      const body = request.body._tag === "Uint8Array" ? request.body.body : new Uint8Array();
      const { proof } = JSON.parse(new TextDecoder().decode(body)) as { proof: string };
      const claims = (yield* decodeRelayJwt(proof)) as Record<string, unknown>;
      yield* verifyRelayJwt(Schema.Unknown, {
        publicKey: String(claims.environmentPublicKey),
        token: proof,
        typ: RELAY_HOST_REQUEST_TYP,
        issuer: `t3-env:${ENVIRONMENT_ID}`,
        audience: RELAY,
      });
      assert.isFalse(state.spent.has(String(claims.jti)), "each proof is fresh");
      state.spent.add(String(claims.jti));
      if (claims.action === "create") state.created.push(claims);
      if (claims.action === "cancel" && (state.status === "pending" || state.status === "approved"))
        state.status = "cancelled";
      const view = {
        requestId: REQUEST_ID,
        status: state.status,
        expiresAt: "2026-12-12T00:00:00.000Z",
        challenge:
          claims.action === "poll" &&
          (state.status === "approved" || (state.status === "linked" && state.relinkChallenge))
            ? "challenge-1"
            : null,
      };
      return HttpClientResponse.fromWeb(request, new Response(JSON.stringify(view)));
    }).pipe(Effect.orDie, Effect.provide(NodeCrypto.layer)),
  );
  return { state, layer: Layer.succeed(HttpClient.HttpClient, client) };
}

function makeLayer(relay: ReturnType<typeof makeFakeRelay>) {
  const secrets = ServerSecretStore.layer.pipe(
    Layer.provide(ServerConfig.layerTest(process.cwd(), { prefix: "t3-host-enrollment-test-" })),
  );
  return Layer.mergeAll(
    EnvironmentKeys.layer.pipe(Layer.provideMerge(secrets)),
    relay.layer,
    Layer.succeed(ServerEnvironment.ServerEnvironmentIdentity, {
      getEnvironmentId: Effect.succeed(ENVIRONMENT_ID),
    }),
  ).pipe(Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));
}

const reported = { hostName: "build-box", platform: "linux", arch: "x64", version: "1.0.0" };

it.effect("links after a delayed approval with only the saved record and key", () => {
  const relay = makeFakeRelay();
  const linked: Array<{ challenge: string; requestId: string }> = [];
  return Effect.gen(function* () {
    const record = yield* HostEnrollment.createHostRequest({
      relayUrl: RELAY,
      address: "theo@example.com",
      inviteCode: INVITE,
      reported,
    });
    const signingKey = yield* EnvironmentKeys.EnvironmentSigningKey;
    const thumbprint = hostKeyThumbprint(signingKey.publicKey)!;
    assert.strictEqual(record.status, "pending");
    assert.strictEqual(record.maskedAddress, "t***@example.com");
    assert.deepEqual(
      record.words,
      hostRequestWords({ requestId: REQUEST_ID, hostKeyThumbprint: thumbprint }),
    );
    // The relay gets a digest of the invite and never the code itself.
    assert.notInclude(JSON.stringify(relay.state.created), INVITE);
    assert.isString(relay.state.created[0]!.inviteDigest);

    const link = (input: { record: HostEnrollment.LocalHostRequest; challenge: string }) =>
      Effect.sync(() => {
        linked.push({ challenge: input.challenge, requestId: input.record.requestId });
      });
    // Still pending: keep polling, nothing links.
    assert.isTrue(yield* HostEnrollment.stepHostEnrollment(link));
    assert.deepEqual(linked, []);

    // Approved while nothing on this machine was running. A restarted server has only the
    // saved record and its key, which is all the next step reads.
    relay.state.status = "approved";
    assert.isFalse(yield* HostEnrollment.stepHostEnrollment(link));
    assert.deepEqual(linked, [{ challenge: "challenge-1", requestId: REQUEST_ID }]);
    assert.strictEqual((yield* HostEnrollment.readLocalHostRequest)?.status, "linked");
    // A linked record stops polling for good.
    const before = relay.state.requests;
    assert.isFalse(yield* HostEnrollment.stepHostEnrollment(link));
    assert.strictEqual(relay.state.requests, before);
  }).pipe(Effect.provide(makeLayer(relay)));
});

it.effect("keeps retrying when linking fails after approval or during recovery relink", () => {
  const relay = makeFakeRelay();
  return Effect.gen(function* () {
    yield* HostEnrollment.createHostRequest({
      relayUrl: RELAY,
      address: "theo@example.com",
      inviteCode: null,
      reported,
    });
    relay.state.status = "approved";
    const failing = () =>
      Effect.fail(
        new HostEnrollment.HostEnrollmentUnavailableError({ message: "tunnel limit reached" }),
      );
    assert.isTrue(yield* HostEnrollment.stepHostEnrollment(failing));
    const record = yield* HostEnrollment.readLocalHostRequest;
    assert.strictEqual(record?.status, "approved");
    assert.strictEqual(record?.lastError, "tunnel limit reached");

    // If the relay already committed linked and returned a recovery challenge, stay locally
    // active until credential installation actually succeeds.
    relay.state.status = "linked";
    relay.state.relinkChallenge = true;
    assert.isTrue(yield* HostEnrollment.stepHostEnrollment(failing));
    assert.strictEqual((yield* HostEnrollment.readLocalHostRequest)?.status, "approved");

    // If the relay stops offering a recovery challenge before local credentials are installed,
    // stop polling without falsely claiming the host is linked locally.
    relay.state.relinkChallenge = false;
    assert.isFalse(yield* HostEnrollment.stepHostEnrollment(() => Effect.die("no challenge")));
    const expired = yield* HostEnrollment.readLocalHostRequest;
    assert.strictEqual(expired?.status, "expired");
    assert.isString(expired?.lastError);

    // Re-create, recover with a challenge, and finish installing credentials -> now linked.
    relay.state.status = "pending";
    yield* HostEnrollment.createHostRequest({
      relayUrl: RELAY,
      address: "theo@example.com",
      inviteCode: null,
      reported,
    });
    relay.state.status = "linked";
    relay.state.relinkChallenge = true;
    // Partial local config (user ID without relay credential and runtime config) must NOT mark
    // the request linked when the relay still offers a recovery challenge.
    const secrets = yield* ServerSecretStore.ServerSecretStore;
    yield* secrets.set(CLOUD_LINKED_USER_ID, new TextEncoder().encode("user_partial"));
    assert.isFalse(yield* HostEnrollment.hasCompletedLocalCloudLink(true));
    assert.isTrue(yield* HostEnrollment.stepHostEnrollment(failing));
    assert.strictEqual((yield* HostEnrollment.readLocalHostRequest)?.status, "approved");

    // Once core secrets are present, publish-only completion is recognized, while managed
    // completion also requires both runtime config and confirmed connector startup.
    yield* secrets.set(RELAY_ENVIRONMENT_CREDENTIAL_SECRET, new TextEncoder().encode("t3env_ok"));
    yield* secrets.set(CLOUD_MINT_PUBLIC_KEY, new TextEncoder().encode("mint-pk"));
    assert.isTrue(yield* HostEnrollment.hasCompletedLocalCloudLink(false));
    assert.isFalse(yield* HostEnrollment.hasCompletedLocalCloudLink(true));
    // If a managed link saved runtime config but connector startup failed (no confirmed origin),
    // retrying createHostRequest reuses the recovering request instead of creating a replacement.
    yield* secrets.set(CLOUD_ENDPOINT_RUNTIME_CONFIG, new TextEncoder().encode("{}"));
    assert.isFalse(yield* HostEnrollment.hasCompletedLocalCloudLink(true));
    const createdBeforeRetry = relay.state.created.length;
    const reused = yield* HostEnrollment.createHostRequest({
      relayUrl: RELAY,
      address: "theo@example.com",
      inviteCode: null,
      reported,
    });
    assert.strictEqual(reused.requestId, REQUEST_ID);
    assert.strictEqual(reused.status, "approved");
    assert.strictEqual(relay.state.created.length, createdBeforeRetry);

    // A different recipient that shares the same masked prefix (`t***@example.com`) must NOT
    // reuse the approved request.
    const collisionError = yield* Effect.flip(
      HostEnrollment.createHostRequest({
        relayUrl: RELAY,
        address: "tina@example.com",
        inviteCode: null,
        reported,
      }),
    );
    assert.strictEqual(collisionError._tag, "HostEnrollmentInputError");
    assert.include(collisionError.message, "incomplete T3 Connect link");

    // If recovery expires while the local managed link is still incomplete, createHostRequest
    // reports the incomplete link instead of silently treating it as linked.
    relay.state.relinkChallenge = false;
    const incompleteError = yield* Effect.flip(
      HostEnrollment.createHostRequest({
        relayUrl: RELAY,
        address: "theo@example.com",
        inviteCode: null,
        reported,
      }),
    );
    assert.strictEqual(incompleteError._tag, "HostEnrollmentInputError");
    assert.include(incompleteError.message, "incomplete T3 Connect link");
    assert.strictEqual((yield* HostEnrollment.readLocalHostRequest)?.status, "expired");

    // Confirmed origin completes managed link detection, while a relay view still offering a
    // recovery challenge keeps `localUpdateForRelayView` at `approved`.
    yield* secrets.set(CLOUD_ENDPOINT_CONFIRMED_ORIGIN, new TextEncoder().encode("{}"));
    assert.isTrue(yield* HostEnrollment.hasCompletedLocalCloudLink(true));
    assert.strictEqual(
      HostEnrollment.localUpdateForRelayView(
        { status: "linked", expiresAt: "2026-12-12T00:00:00.000Z", challenge: "c" },
        true,
      ).status,
      "approved",
    );

    // Clear the simulated link secrets, create a fresh request, and finish linking cleanly.
    yield* Effect.all([
      secrets.remove(CLOUD_LINKED_USER_ID),
      secrets.remove(RELAY_ENVIRONMENT_CREDENTIAL_SECRET),
      secrets.remove(CLOUD_MINT_PUBLIC_KEY),
      secrets.remove(CLOUD_ENDPOINT_RUNTIME_CONFIG),
      secrets.remove(CLOUD_ENDPOINT_CONFIRMED_ORIGIN),
    ]);
    relay.state.status = "pending";
    yield* HostEnrollment.createHostRequest({
      relayUrl: RELAY,
      address: "theo@example.com",
      inviteCode: null,
      reported,
    });
    relay.state.status = "linked";
    relay.state.relinkChallenge = true;

    assert.isFalse(yield* HostEnrollment.stepHostEnrollment(() => Effect.void));
    assert.strictEqual((yield* HostEnrollment.readLocalHostRequest)?.status, "linked");

    // Atomic removal prevents a stale update from resurrecting a disconnected request.
    relay.state.status = "pending";
    const fresh = yield* HostEnrollment.createHostRequest({
      relayUrl: RELAY,
      address: "theo@example.com",
      inviteCode: null,
      reported,
    });
    const removed = yield* HostEnrollment.removeLocalHostRequest();
    assert.strictEqual(removed?.requestId, fresh.requestId);
    assert.isNull(yield* HostEnrollment.updateLocalHostRequest(fresh, { status: "approved" }));
    assert.isNull(yield* HostEnrollment.readLocalHostRequest);
  }).pipe(Effect.provide(makeLayer(relay)));
});

it.effect("stops for good when the request is rejected or cancelled", () => {
  const relay = makeFakeRelay();
  return Effect.gen(function* () {
    const record = yield* HostEnrollment.createHostRequest({
      relayUrl: RELAY,
      address: "theo@example.com",
      inviteCode: null,
      reported,
    });
    const view = yield* HostEnrollment.cancelHostRequest(record);
    assert.strictEqual(view.status, "cancelled");
    const never = () => Effect.die("must not link");
    assert.isFalse(yield* HostEnrollment.stepHostEnrollment(never));
    assert.strictEqual((yield* HostEnrollment.readLocalHostRequest)?.status, "cancelled");
    relay.state.status = "approved";
    assert.isFalse(yield* HostEnrollment.stepHostEnrollment(never));

    // A pending request is also cancelled automatically if another path already linked the host.
    relay.state.status = "pending";
    yield* HostEnrollment.createHostRequest({
      relayUrl: RELAY,
      address: "theo@example.com",
      inviteCode: null,
      reported,
    });
    const secrets = yield* ServerSecretStore.ServerSecretStore;
    yield* secrets.set(CLOUD_LINKED_USER_ID, new TextEncoder().encode("user_other"));
    yield* secrets.set(
      RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
      new TextEncoder().encode("t3env_other"),
    );
    yield* secrets.set(CLOUD_MINT_PUBLIC_KEY, new TextEncoder().encode("mint-pk"));
    assert.isFalse(yield* HostEnrollment.stepHostEnrollment(never));
    assert.strictEqual((yield* HostEnrollment.readLocalHostRequest)?.status, "cancelled");
    assert.strictEqual(relay.state.status, "cancelled");
  }).pipe(Effect.provide(makeLayer(relay)));
});

it.effect("rejects a malformed invite or address before contacting the relay", () => {
  const relay = makeFakeRelay();
  return Effect.gen(function* () {
    const badInvite = yield* Effect.flip(
      HostEnrollment.createHostRequest({
        relayUrl: RELAY,
        address: "theo@example.com",
        inviteCode: "t3inv_short",
        reported,
      }),
    );
    assert.strictEqual(badInvite._tag, "HostEnrollmentInputError");
    const badAddress = yield* Effect.flip(
      HostEnrollment.createHostRequest({
        relayUrl: RELAY,
        address: "not an address",
        inviteCode: null,
        reported,
      }),
    );
    assert.strictEqual(badAddress._tag, "HostEnrollmentInputError");
    assert.strictEqual(relay.state.requests, 0);
  }).pipe(Effect.provide(makeLayer(relay)));
});

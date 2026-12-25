import { describe, expect, it } from "@effect/vitest";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's Crypto has no generateKeyPairSync.
import * as NodeCrypto from "node:crypto";
import { EnvironmentId } from "@t2code/contracts/baseSchemas";
import { RELAY_CLOUD_MINT_KEYS_PATH } from "@t2code/contracts/relay";
import {
  RELAY_HEALTH_REQUEST_TYP,
  type RelayMintKey,
  relayKeyId,
  relayMintKeyFromPem,
  signRelayJwt,
  signRelayKeyManifest,
} from "@t2code/shared/relayJwt";
import * as Clock from "effect/Clock";
import * as Deferred from "effect/Deferred";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Signature from "effect/crypto/Signature";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as Jwk from "effect/jose/Jwk";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
import * as UrlParams from "effect/http/UrlParams";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as TestClock from "effect/testing/TestClock";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as CloudMintKeys from "./CloudMintKeys.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import {
  CLOUD_MINT_KEY_MANIFEST,
  CLOUD_MINT_PUBLIC_KEY,
  RELAY_ENVIRONMENT_CREDENTIAL_SECRET,
  RELAY_URL_SECRET,
} from "./config.ts";

const ISSUER = "https://relay.example";
const AUDIENCE = "t2-env:env-1";
const Claims = Schema.Struct({ iss: Schema.String, sub: Schema.String });

const keyPair = () => {
  const pair = NodeCrypto.generateKeyPairSync("ed25519", {
    privateKeyEncoding: { format: "pem", type: "pkcs8" },
    publicKeyEncoding: { format: "pem", type: "spki" },
  });
  return { ...pair, listed: relayMintKeyFromPem(pair.publicKey) };
};

// A key of an algorithm this build does not implement; it carries it but cannot verify with it.
const futureKey: RelayMintKey = {
  kid: "future-key",
  alg: "SLH-DSA-SHA2-128s",
  jwk: { kty: "AKP", alg: "SLH-DSA-SHA2-128s", pub: "AAAA" },
};

const mlDsaKeyPair = Effect.gen(function* () {
  const pair = yield* Jwk.generateKeyPair({ algorithm: "ML-DSA-65" });
  const publicKey = yield* Jwk.importPublic(pair.publicKey, "ML-DSA-65");
  const { kty, alg, pub } = pair.publicKey as { kty: string; alg: string; pub: string };
  const listed: RelayMintKey = { kid: yield* relayKeyId(publicKey), alg, jwk: { kty, alg, pub } };
  return {
    privateKey: yield* Jwk.importPrivate(pair.privateKey, "ML-DSA-65"),
    publicKey: yield* Jwk.exportSpki(publicKey, { format: "pem" }),
    listed,
  };
});

const crypto = Layer.mergeAll(Signature.layerWebCrypto, Digest.layerWebCrypto).pipe(
  Layer.provide(SecureRandom.layerWebCrypto),
);

const makeHost = () => {
  const stored = new Map<string, Uint8Array>();
  const relay = {
    status: 200,
    manifests: [] as Array<string>,
    fetches: 0,
    after: undefined as string | undefined,
    // When set, a fetch waits for it, so a test can act while discovery is in flight.
    gate: undefined as Deferred.Deferred<void> | undefined,
    fetchStarted: undefined as Deferred.Deferred<void> | undefined,
    readiness: { manifests: [] as Array<string>, retryAfterSeconds: 3_600 },
    readinessReports: [] as Array<unknown>,
    readinessSentTo: [] as Array<[origin: string, authorization: string | undefined]>,
    readinessReported: undefined as Deferred.Deferred<void> | undefined,
  };
  const store = {
    failManifestReads: false,
    failManifestWrites: false,
    manifestWritten: undefined as Deferred.Deferred<void> | undefined,
    credentialRead: undefined as Deferred.Deferred<void> | undefined,
    // When set, reading the relay credential waits for it.
    credentialGate: undefined as Deferred.Deferred<void> | undefined,
  };
  // Completes the signal a test is waiting on, once.
  const signal = (done: Deferred.Deferred<void> | undefined) =>
    done === undefined ? Effect.void : Deferred.succeed(done, undefined);
  const secrets = ServerSecretStore.ServerSecretStore.of({
    get: (name) =>
      store.failManifestReads && name === CLOUD_MINT_KEY_MANIFEST
        ? Effect.fail(
            new ServerSecretStore.SecretStoreReadError({ resource: name, cause: "unreadable" }),
          )
        : Effect.gen(function* () {
            if (name === RELAY_ENVIRONMENT_CREDENTIAL_SECRET) {
              yield* signal(store.credentialRead);
              if (store.credentialGate !== undefined) yield* Deferred.await(store.credentialGate);
            }
            return Option.fromUndefinedOr(stored.get(name));
          }),
    set: (name, value) =>
      store.failManifestWrites && name === CLOUD_MINT_KEY_MANIFEST
        ? Effect.fail(
            new ServerSecretStore.SecretStorePersistError({ resource: name, cause: "unwritable" }),
          )
        : Effect.sync(() => void stored.set(name, value)).pipe(
            Effect.andThen(
              name === CLOUD_MINT_KEY_MANIFEST ? signal(store.manifestWritten) : Effect.void,
            ),
          ),
    create: (name, value) => Effect.sync(() => void stored.set(name, value)),
    getOrCreateRandom: () => Effect.die("unused"),
    remove: (name) => Effect.sync(() => void stored.delete(name)),
  });
  const http = HttpClient.make((request) =>
    Effect.gen(function* () {
      if (request.method === "POST") {
        const sent = yield* HttpClientRequest.toWeb(request).pipe(Effect.orDie);
        relay.readinessReports.push(yield* Effect.promise(() => sent.json()));
        const url = new URL(request.url);
        expect(url.pathname).toBe("/v1/environments/env-1/mint-key-readiness");
        relay.readinessSentTo.push([url.origin, request.headers.authorization]);
        yield* signal(relay.readinessReported);
        return HttpClientResponse.fromWeb(request, Response.json(relay.readiness));
      }
      relay.fetches += 1;
      expect(request.url).toBe(`${ISSUER}${RELAY_CLOUD_MINT_KEYS_PATH}`);
      relay.after = Option.getOrUndefined(UrlParams.getFirst(request.urlParams, "after"));
      // Answer with what the relay served when the request arrived, even if held at the gate.
      const { manifests, status, gate } = relay;
      yield* signal(relay.fetchStarted);
      if (gate !== undefined) yield* Deferred.await(gate);
      return HttpClientResponse.fromWeb(request, Response.json({ manifests }, { status }));
    }),
  );
  // A fresh layer per call models a server restart over the same secret store.
  const layer = () =>
    CloudMintKeys.layer.pipe(
      Layer.provide(Layer.succeed(ServerSecretStore.ServerSecretStore, secrets)),
      Layer.provide(Layer.succeed(HttpClient.HttpClient, http)),
      Layer.provide(
        Layer.succeed(ServerEnvironment.ServerEnvironment, {
          setEnvironmentLabel: () => Effect.void,
          getEnvironmentId: Effect.succeed(EnvironmentId.make("env-1")),
          getDescriptor: Effect.die("unused"),
        }),
      ),
      Layer.provide(crypto),
    );
  const pin = (publicKey: string) =>
    Effect.all([
      secrets.set(CLOUD_MINT_PUBLIC_KEY, new TextEncoder().encode(publicKey)),
      secrets.set(RELAY_URL_SECRET, new TextEncoder().encode(ISSUER)),
      secrets.set(RELAY_ENVIRONMENT_CREDENTIAL_SECRET, new TextEncoder().encode("env-credential")),
    ]);
  const corruptManifest = () =>
    secrets.set(CLOUD_MINT_KEY_MANIFEST, new TextEncoder().encode("not a manifest"));
  return { relay, store, layer, pin, corruptManifest, stored, secrets };
};

const proof = (privateKey: string | Jwk.PrivateKey, kid: string | undefined) =>
  Effect.gen(function* () {
    const now = Math.floor((yield* Clock.currentTimeMillis) / 1_000);
    const token = yield* signRelayJwt({
      privateKey,
      typ: RELAY_HEALTH_REQUEST_TYP,
      kid,
      payload: { iss: ISSUER, aud: AUDIENCE, sub: "user", iat: now, exp: now + 60 },
    });
    const keys = yield* CloudMintKeys.CloudMintKeys;
    const verified = yield* keys.verify(Claims, {
      token,
      typ: RELAY_HEALTH_REQUEST_TYP,
      issuer: ISSUER,
      audience: AUDIENCE,
    });
    return verified._tag;
  });
const accepts = (privateKey: string | Jwk.PrivateKey, kid: string | undefined) =>
  Effect.map(proof(privateKey, kid), (tag) => tag === "Verified");

const manifest = (
  signer: { readonly privateKey: string | Jwk.PrivateKey },
  signerKid: string,
  generation: number,
  keys: ReadonlyArray<RelayMintKey>,
) =>
  signRelayKeyManifest({
    privateKey: signer.privateKey,
    signerKid,
    issuer: ISSUER,
    generation,
    keys,
  });

type Signal = "credentialRead" | "fetchStarted" | "manifestWritten" | "readinessReported";

// Runs `action` and waits for the background work it starts to reach `slot`. Later
// verifications queue behind the refresh lock, so the fetch starting is enough to order them.
const awaitSignal = <A, E, R>(
  target: { [K in Signal]?: Deferred.Deferred<void> | undefined },
  slot: Signal,
  action: Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const done = yield* Deferred.make<void>();
    target[slot] = done;
    const result = yield* action;
    yield* Deferred.await(done);
    target[slot] = undefined;
    return result;
  });

describe("CloudMintKeys", () => {
  it.effect("follows signed manifests and retires the keys they drop", () => {
    const host = makeHost();
    const a = keyPair();
    const b = keyPair();
    return Effect.gen(function* () {
      const keyA = yield* a.listed;
      const keyB = yield* b.listed;
      yield* host.pin(a.publicKey);
      yield* Effect.gen(function* () {
        // The pinned key verifies with and without its id; the first verified token checks once.
        expect(
          yield* awaitSignal(host.relay, "fetchStarted", accepts(a.privateKey, undefined)),
        ).toBe(true);
        expect(yield* accepts(a.privateKey, keyA.kid)).toBe(true);
        expect(host.relay.fetches).toBe(1);

        // Generation 1 adds B next to A; generation 2, signed by B, keeps B and a key this build
        // cannot verify, and drops A.
        host.relay.manifests = [
          yield* manifest(a, keyA.kid, 1, [keyA, keyB]),
          yield* manifest(b, keyB.kid, 2, [keyB, futureKey]),
        ];
        yield* TestClock.adjust("1 minute");
        expect(yield* accepts(b.privateKey, keyB.kid)).toBe(true);
        expect(host.relay.fetches).toBe(2);
        // A and the pinned key's id-less tokens are retired along with its authority. A named key
        // the host does not know is "not yet" rather than forged, so relay work is held.
        expect(yield* proof(a.privateKey, keyA.kid)).toBe("Unavailable");
        expect(yield* proof(a.privateKey, undefined)).toBe("Rejected");
      }).pipe(Effect.provide(host.layer()));

      // After a restart the followed generation still holds: B verifies from storage and A stays
      // retired. B's token starts the once-per-start check, which finds nothing new.
      yield* Effect.gen(function* () {
        expect(
          yield* awaitSignal(host.relay, "fetchStarted", accepts(b.privateKey, keyB.kid)),
        ).toBe(true);
        expect(host.relay.fetches).toBe(3);
        expect(yield* accepts(a.privateKey, keyA.kid)).toBe(false);

        // An unreadable manifest fails closed instead of reviving the pinned key.
        host.store.failManifestReads = true;
        expect(yield* accepts(a.privateKey, undefined)).toBe(false);
        expect(yield* accepts(b.privateKey, keyB.kid)).toBe(false);
        host.store.failManifestReads = false;

        // So does a readable manifest that no longer decodes.
        const followed = host.stored.get(CLOUD_MINT_KEY_MANIFEST);
        yield* host.corruptManifest();
        expect(yield* accepts(a.privateKey, undefined)).toBe(false);
        expect(yield* accepts(b.privateKey, keyB.kid)).toBe(false);
        host.stored.set(CLOUD_MINT_KEY_MANIFEST, followed!);
        expect(yield* accepts(b.privateKey, keyB.kid)).toBe(true);
      }).pipe(Effect.provide(host.layer()));

      // A relink pins another root; keys followed from the old one no longer count.
      yield* host.pin(keyPair().publicKey);
      yield* Effect.gen(function* () {
        expect(yield* accepts(b.privateKey, keyB.kid)).toBe(false);
      }).pipe(Effect.provide(host.layer()));
    }).pipe(Effect.provide(crypto));
  });

  it.effect("moves from the pinned Ed25519 key to an ML-DSA one", () => {
    const host = makeHost();
    const a = keyPair();
    return Effect.gen(function* () {
      const keyA = yield* a.listed;
      const next = yield* mlDsaKeyPair;
      const kid = next.listed.kid;
      yield* host.pin(a.publicKey);
      host.relay.manifests = [yield* manifest(a, keyA.kid, 1, [keyA, next.listed])];
      expect(yield* accepts(next.privateKey, kid)).toBe(true);
      expect(yield* accepts(a.privateKey, keyA.kid)).toBe(true);
      // The key id picks the key, and the key fixes the algorithm.
      expect(yield* proof(a.privateKey, kid)).toBe("Rejected");

      // The ML-DSA key then retires the Ed25519 one.
      host.relay.manifests = [
        ...host.relay.manifests,
        yield* manifest(next, kid, 2, [next.listed]),
      ];
      yield* TestClock.adjust("25 hours");
      expect(yield* awaitSignal(host.store, "manifestWritten", accepts(next.privateKey, kid))).toBe(
        true,
      );
      expect(yield* accepts(a.privateKey, keyA.kid)).toBe(false);
      expect(yield* accepts(a.privateKey, undefined)).toBe(false);
      expect(yield* accepts(next.privateKey, kid)).toBe(true);
    }).pipe(Effect.provide(Layer.merge(host.layer(), crypto)));
  });

  it.effect("a link that pins an ML-DSA key never trusts the Ed25519 one before it", () => {
    const host = makeHost();
    const a = keyPair();
    const c = keyPair();
    return Effect.gen(function* () {
      const keyA = yield* a.listed;
      const next = yield* mlDsaKeyPair;
      const kid = next.listed.kid;
      yield* host.pin(next.publicKey);
      // The history the relay serves everyone, from before this link: A introduced the new key.
      host.relay.manifests = [
        yield* manifest(a, keyA.kid, 1, [keyA, next.listed]),
        yield* manifest(a, keyA.kid, 2, [keyA]),
      ];
      expect(yield* proof(a.privateKey, keyA.kid)).toBe("Unavailable");
      expect(host.relay.fetches).toBe(1);
      expect(host.stored.has(CLOUD_MINT_KEY_MANIFEST)).toBe(false);
      expect(yield* accepts(next.privateKey, kid)).toBe(true);

      // It still follows later rotations signed by the key it pinned.
      const keyC = yield* c.listed;
      host.relay.manifests = [
        ...host.relay.manifests,
        yield* manifest(next, kid, 3, [next.listed, keyC]),
      ];
      yield* TestClock.adjust("1 minute");
      expect(yield* accepts(c.privateKey, keyC.kid)).toBe(true);
    }).pipe(Effect.provide(Layer.merge(host.layer(), crypto)));
  });

  it.effect("tells the relay it can verify a newer key, and retires the old one when told", () => {
    const host = makeHost();
    const a = keyPair();
    return Effect.gen(function* () {
      const keyA = yield* a.listed;
      const next = yield* mlDsaKeyPair;
      const kid = next.listed.kid;
      yield* host.pin(a.publicKey);
      // With one key there is nothing to retire, so nothing is reported.
      yield* awaitSignal(host.relay, "fetchStarted", accepts(a.privateKey, keyA.kid));
      expect(yield* accepts(a.privateKey, keyA.kid)).toBe(true);
      expect(host.relay.readinessReports).toEqual([]);

      host.relay.manifests = [yield* manifest(a, keyA.kid, 1, [keyA, next.listed])];
      yield* TestClock.adjust("2 minutes");
      yield* awaitSignal(host.relay, "readinessReported", accepts(next.privateKey, kid));
      expect(host.relay.readinessReports).toEqual([{ generation: 1, keys: [keyA.kid, kid] }]);
      expect(host.relay.readinessSentTo).toEqual([[ISSUER, "Bearer env-credential"]]);

      // "Not yet" keeps both keys, and the relay says when to ask again. An unknown key id waits
      // for the report to finish, since both hold the refresh lock.
      expect(yield* proof(a.privateKey, "unknown")).toBe("Unavailable");
      yield* TestClock.adjust("59 minutes");
      expect(yield* accepts(a.privateKey, keyA.kid)).toBe(true);
      expect(yield* proof(a.privateKey, "unknown")).toBe("Unavailable");
      expect(host.relay.readinessReports).toHaveLength(1);

      host.relay.readiness.manifests = [yield* manifest(next, kid, 2, [next.listed])];
      yield* TestClock.adjust("2 minutes");
      yield* awaitSignal(host.store, "manifestWritten", accepts(a.privateKey, keyA.kid));
      expect(host.relay.readinessReports).toHaveLength(2);
      expect(yield* accepts(a.privateKey, keyA.kid)).toBe(false);
      expect(yield* accepts(next.privateKey, kid)).toBe(true);

      yield* TestClock.adjust("2 hours");
      expect(yield* accepts(next.privateKey, kid)).toBe(true);
      expect(yield* proof(a.privateKey, "unknown")).toBe("Unavailable");
      expect(host.relay.readinessReports).toHaveLength(2);
    }).pipe(Effect.provide(Layer.merge(host.layer(), crypto)));
  });

  it.effect(
    "a relink during a readiness report never sends one relay the other's credential",
    () => {
      const host = makeHost();
      const a = keyPair();
      return Effect.gen(function* () {
        const keyA = yield* a.listed;
        const next = yield* mlDsaKeyPair;
        const keys = yield* CloudMintKeys.CloudMintKeys;
        yield* host.pin(a.publicKey);
        host.relay.manifests = [yield* manifest(a, keyA.kid, 1, [keyA, next.listed])];
        // Holds the report after it has read the relay's URL and before it reads the credential.
        const gate = yield* Deferred.make<void>();
        host.store.credentialGate = gate;
        yield* awaitSignal(host.store, "credentialRead", accepts(next.privateKey, next.listed.kid));
        const encode = (value: string) => new TextEncoder().encode(value);
        const relink = yield* Effect.forkChild(
          keys.replaceLink(
            Effect.all([
              host.secrets.set(RELAY_URL_SECRET, encode("https://other-relay.example")),
              host.secrets.set(RELAY_ENVIRONMENT_CREDENTIAL_SECRET, encode("other-credential")),
            ]),
          ),
          { startImmediately: true },
        );
        yield* awaitSignal(host.relay, "readinessReported", Deferred.succeed(gate, undefined));
        yield* Fiber.join(relink);
        expect(host.relay.readinessSentTo).toEqual([[ISSUER, "Bearer env-credential"]]);
      }).pipe(Effect.provide(Layer.merge(host.layer(), crypto)));
    },
  );

  it.effect(
    "a restarted host picks up a published retirement from its first verified token",
    () => {
      const host = makeHost();
      const a = keyPair();
      const b = keyPair();
      return Effect.gen(function* () {
        const keyA = yield* a.listed;
        const keyB = yield* b.listed;
        yield* host.pin(a.publicKey);
        host.relay.manifests = [yield* manifest(a, keyA.kid, 1, [keyA, keyB])];
        yield* Effect.gen(function* () {
          expect(yield* accepts(b.privateKey, keyB.kid)).toBe(true);
        }).pipe(Effect.provide(host.layer()));

        // The relay retires A while the host is down; it keeps using known keys after restarting.
        host.relay.manifests = [...host.relay.manifests, yield* manifest(b, keyB.kid, 2, [keyB])];
        const fetchesBefore = host.relay.fetches;
        yield* Effect.gen(function* () {
          // That verification refreshes in the background, without waiting for an unknown kid.
          expect(
            yield* awaitSignal(host.store, "manifestWritten", accepts(a.privateKey, keyA.kid)),
          ).toBe(true);
          expect(host.relay.fetches).toBe(fetchesBefore + 1);
          expect(host.relay.after).toBe("1");
          expect(yield* accepts(a.privateKey, keyA.kid)).toBe(false);
        }).pipe(Effect.provide(host.layer()));
      }).pipe(Effect.provide(crypto));
    },
  );

  it.effect("ignores manifests no current key signed, and retries failed discovery", () => {
    const host = makeHost();
    const a = keyPair();
    const rogue = keyPair();
    const b = keyPair();
    return Effect.gen(function* () {
      const keyA = yield* a.listed;
      const keyRogue = yield* rogue.listed;
      const keyB = yield* b.listed;
      yield* host.pin(a.publicKey);

      host.relay.manifests = [yield* manifest(rogue, keyRogue.kid, 1, [keyRogue])];
      expect(yield* accepts(rogue.privateKey, keyRogue.kid)).toBe(false);
      expect(host.relay.fetches).toBe(1);

      // Within the interval after a successful fetch, unknown ids do not refetch.
      expect(yield* accepts(rogue.privateKey, keyRogue.kid)).toBe(false);
      expect(host.relay.fetches).toBe(1);

      // A signed manifest whose key does not match its kid is not followed, so the set stays usable.
      yield* TestClock.adjust("5 minutes");
      host.relay.manifests = [yield* manifest(a, keyA.kid, 1, [{ ...keyB, kid: keyA.kid }])];
      expect(yield* accepts(b.privateKey, keyB.kid)).toBe(false);
      expect(yield* accepts(a.privateKey, keyA.kid)).toBe(true);
      expect(host.relay.fetches).toBe(2);

      yield* TestClock.adjust("5 minutes");
      host.relay.status = 503;
      host.relay.manifests = [yield* manifest(a, keyA.kid, 1, [keyA, keyB])];
      expect(yield* accepts(b.privateKey, keyB.kid)).toBe(false);
      expect(host.relay.fetches).toBe(3);

      // Failed fetches and failed writes both back off for seconds, not the full interval.
      host.relay.status = 200;
      host.store.failManifestWrites = true;
      yield* TestClock.adjust("2 seconds");
      expect(yield* accepts(b.privateKey, keyB.kid)).toBe(false);
      expect(host.relay.fetches).toBe(4);
      host.store.failManifestWrites = false;
      yield* TestClock.adjust("4 seconds");
      expect(yield* accepts(b.privateKey, keyB.kid)).toBe(true);
      expect(host.relay.fetches).toBe(5);

      // A relay without the endpoint has nothing to follow: the full interval, not a retry.
      host.relay.status = 404;
      yield* TestClock.adjust("1 minute");
      expect(yield* accepts(rogue.privateKey, keyRogue.kid)).toBe(false);
      expect(host.relay.fetches).toBe(6);
      yield* TestClock.adjust("30 seconds");
      expect(yield* accepts(rogue.privateKey, keyRogue.kid)).toBe(false);
      expect(host.relay.fetches).toBe(6);
    }).pipe(Effect.provide(Layer.merge(host.layer(), crypto)));
  });

  it.effect("a relink during discovery is never undone by it", () => {
    const host = makeHost();
    const a = keyPair();
    const b = keyPair();
    const c = keyPair();
    return Effect.gen(function* () {
      const keyA = yield* a.listed;
      const listedB = yield* b.listed;
      const keyC = yield* c.listed;
      // B is listed under the fully specified algorithm name, in the listing and the JWK.
      const keyB = { ...listedB, alg: "Ed25519", jwk: { ...listedB.jwk, alg: "Ed25519" } };
      const keys = yield* CloudMintKeys.CloudMintKeys;
      yield* host.pin(a.publicKey);
      host.relay.manifests = [yield* manifest(a, keyA.kid, 1, [keyA, keyB])];
      expect(yield* accepts(b.privateKey, keyB.kid)).toBe(true);

      // A day later B's token starts a background check that finds generation 2 trusting C. While
      // that fetch is in flight, the same key A is linked again.
      yield* TestClock.adjust("25 hours");
      host.relay.manifests = [
        ...host.relay.manifests,
        yield* manifest(b, keyB.kid, 2, [keyB, keyC]),
      ];
      const gate = yield* Deferred.make<void>();
      host.relay.gate = gate;
      expect(yield* awaitSignal(host.relay, "fetchStarted", accepts(b.privateKey, keyB.kid))).toBe(
        true,
      );
      yield* keys.replaceLink(
        host.pin(a.publicKey).pipe(Effect.andThen(host.secrets.remove(CLOUD_MINT_KEY_MANIFEST))),
      );
      host.relay.gate = undefined;
      host.relay.manifests = [];
      // The new link's first verified token starts its own check even though the old one is still
      // running; that check runs once the old one, which must not persist, releases the lock.
      const releaseOldFetch = Deferred.succeed(gate, undefined);
      expect(
        yield* awaitSignal(
          host.relay,
          "fetchStarted",
          accepts(a.privateKey, keyA.kid).pipe(Effect.tap(() => releaseOldFetch)),
        ),
      ).toBe(true);
      expect(host.stored.has(CLOUD_MINT_KEY_MANIFEST)).toBe(false);
      expect(yield* proof(c.privateKey, keyC.kid)).not.toBe("Verified");
    }).pipe(Effect.provide(Layer.merge(host.layer(), crypto)));
  });
});

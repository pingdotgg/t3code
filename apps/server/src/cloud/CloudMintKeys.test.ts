import { describe, expect, it } from "@effect/vitest";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect's Crypto has no generateKeyPairSync.
import * as NodeCrypto from "node:crypto";
import {
  RELAY_CLOUD_MINT_KEYS_PATH,
  type RelayCloudMintKeysResponse,
} from "@t3tools/contracts/relay";
import {
  relayKeyId,
  RELAY_HEALTH_REQUEST_TYP,
  signRelayJwt,
  signRelayKeyEndorsement,
} from "@t3tools/shared/relayJwt";
import * as Clock from "effect/Clock";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Signature from "effect/crypto/Signature";
import * as Effect from "effect/Effect";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import * as CloudMintKeys from "./CloudMintKeys.ts";
import { CLOUD_MINT_PUBLIC_KEY, RELAY_URL_SECRET } from "./config.ts";

const ISSUER = "https://relay.example";
const AUDIENCE = "t3-env:env-1";

const keyPair = () =>
  NodeCrypto.generateKeyPairSync("ed25519", {
    privateKeyEncoding: { format: "pem", type: "pkcs8" },
    publicKeyEncoding: { format: "pem", type: "spki" },
  });

const Claims = Schema.Struct({ iss: Schema.String, sub: Schema.String });

const harness = (relayKeys: () => RelayCloudMintKeysResponse) => {
  const stored = new Map<string, Uint8Array>();
  let fetches = 0;
  const secrets = ServerSecretStore.ServerSecretStore.of({
    get: (name) => Effect.sync(() => Option.fromUndefinedOr(stored.get(name))),
    set: (name, value) => Effect.sync(() => void stored.set(name, value)),
    create: (name, value) => Effect.sync(() => void stored.set(name, value)),
    getOrCreateRandom: () => Effect.die("unused"),
    remove: (name) => Effect.sync(() => void stored.delete(name)),
  });
  const http = HttpClient.make((request) =>
    Effect.sync(() => {
      fetches += 1;
      expect(request.url).toBe(`${ISSUER}${RELAY_CLOUD_MINT_KEYS_PATH}`);
      return HttpClientResponse.fromWeb(request, Response.json(relayKeys()));
    }),
  );
  const crypto = Layer.mergeAll(Signature.layerWebCrypto, Digest.layerWebCrypto).pipe(
    Layer.provide(SecureRandom.layerWebCrypto),
  );
  const layer = CloudMintKeys.layer.pipe(
    Layer.provide(Layer.succeed(ServerSecretStore.ServerSecretStore, secrets)),
    Layer.provide(Layer.succeed(HttpClient.HttpClient, http)),
    Layer.provideMerge(crypto),
  );
  const pin = (publicKey: string) =>
    Effect.all([
      secrets.set(CLOUD_MINT_PUBLIC_KEY, new TextEncoder().encode(publicKey)),
      secrets.set(RELAY_URL_SECRET, new TextEncoder().encode(ISSUER)),
    ]);
  return { layer, pin, fetchCount: () => fetches };
};

const token = (privateKey: string, kid: string | undefined) =>
  Effect.gen(function* () {
    const now = Math.floor((yield* Clock.currentTimeMillis) / 1_000);
    return yield* signRelayJwt({
      privateKey,
      typ: RELAY_HEALTH_REQUEST_TYP,
      kid,
      payload: { iss: ISSUER, aud: AUDIENCE, sub: "user", iat: now, exp: now + 60 },
    });
  });

const verify = (jwt: string) =>
  CloudMintKeys.CloudMintKeys.pipe(
    Effect.flatMap((keys) =>
      keys.verify(Claims, {
        token: jwt,
        typ: RELAY_HEALTH_REQUEST_TYP,
        issuer: ISSUER,
        audience: AUDIENCE,
      }),
    ),
  );

describe("CloudMintKeys", () => {
  it.effect("follows a rotation the pinned key endorsed, without relinking", () => {
    const pinned = keyPair();
    const next = keyPair();
    let endorsement = "";
    let nextKid = "";
    const { layer, pin, fetchCount } = harness(() => ({
      keys: [{ kid: nextKid, publicKey: next.publicKey, endorsement }],
    }));
    return Effect.gen(function* () {
      yield* pin(pinned.publicKey);
      const pinnedKid = yield* relayKeyId(pinned.publicKey);
      nextKid = yield* relayKeyId(next.publicKey);
      endorsement = yield* signRelayKeyEndorsement({
        privateKey: pinned.privateKey,
        endorserKid: pinnedKid,
        issuer: ISSUER,
        publicKey: next.publicKey,
        issuedAtEpochSeconds: 0,
      });

      // Relays that predate key ids, and the pinned key under its own id, verify without a fetch.
      expect(Option.isSome(yield* verify(yield* token(pinned.privateKey, undefined)))).toBe(true);
      expect(Option.isSome(yield* verify(yield* token(pinned.privateKey, pinnedKid)))).toBe(true);
      expect(fetchCount()).toBe(0);

      expect(Option.isSome(yield* verify(yield* token(next.privateKey, nextKid)))).toBe(true);
      expect(fetchCount()).toBe(1);
      // The endorsed key is persisted, so later tokens need no fetch.
      expect(Option.isSome(yield* verify(yield* token(next.privateKey, nextKid)))).toBe(true);
      expect(fetchCount()).toBe(1);

      // Keys stored under an earlier root stop counting once the environment pins another key,
      // even if a refresh racing the relink wrote them back afterwards.
      yield* pin(keyPair().publicKey);
      expect(Option.isNone(yield* verify(yield* token(next.privateKey, nextKid)))).toBe(true);
    }).pipe(Effect.provide(layer));
  });

  it.effect("rejects a listed key no trusted key endorsed, and rate-limits refetches", () => {
    const pinned = keyPair();
    const rogue = keyPair();
    let rogueKid = "";
    let endorsement = "";
    const { layer, pin, fetchCount } = harness(() => ({
      keys: [{ kid: rogueKid, publicKey: rogue.publicKey, endorsement }],
    }));
    return Effect.gen(function* () {
      yield* pin(pinned.publicKey);
      rogueKid = yield* relayKeyId(rogue.publicKey);
      // Self-endorsed: signed by the key it vouches for, not by the pinned one.
      endorsement = yield* signRelayKeyEndorsement({
        privateKey: rogue.privateKey,
        endorserKid: rogueKid,
        issuer: ISSUER,
        publicKey: rogue.publicKey,
        issuedAtEpochSeconds: 0,
      });

      expect(Option.isNone(yield* verify(yield* token(rogue.privateKey, rogueKid)))).toBe(true);
      expect(Option.isNone(yield* verify(yield* token(rogue.privateKey, rogueKid)))).toBe(true);
      expect(fetchCount()).toBe(1);
    }).pipe(Effect.provide(layer));
  });
});

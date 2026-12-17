// Relay tokens are verified with the mint key pinned at link time, plus keys the relay later
// endorsed with an already-trusted key. That lets the relay rotate its mint key without relinking.
import { RELAY_CLOUD_MINT_KEYS_PATH, RelayCloudMintKeysResponse } from "@t3tools/contracts/relay";
import {
  readRelayJwtKeyId,
  relayKeyId,
  type RelayTrustedKey,
  verifyRelayJwt,
  verifyRelayKeyEndorsement,
} from "@t3tools/shared/relayJwt";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Signature from "effect/crypto/Signature";
import * as DateTime from "effect/DateTime";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { CLOUD_MINT_ENDORSED_KEYS, CLOUD_MINT_PUBLIC_KEY, RELAY_URL_SECRET } from "./config.ts";

// Unknown `kid`s are attacker-controlled on public routes, so refetching is rate limited.
const REFRESH_INTERVAL_MS = 5 * 60 * 1_000;

const EndorsedKeys = Schema.fromJsonString(
  Schema.Array(Schema.Struct({ kid: Schema.String, publicKey: Schema.String })),
);
const decodeEndorsedKeys = Schema.decodeUnknownOption(EndorsedKeys);
const encodeEndorsedKeys = Schema.encodeEffect(EndorsedKeys);

export class CloudMintKeys extends Context.Service<
  CloudMintKeys,
  {
    /**
     * Verifies a relay JWT with the linked environment's trusted mint keys. `None` means it did
     * not verify; there is no linked mint key at all when it fails.
     */
    readonly verify: <A>(
      schema: Schema.ConstraintDecoder<A>,
      input: {
        readonly token: string;
        readonly typ: string;
        readonly issuer: string;
        readonly audience: string;
        readonly maxTokenAge?: Duration.Input;
      },
    ) => Effect.Effect<Option.Option<A>, EnvironmentAuth.ServerAuthCloudMintPublicKeyMissingError>;
  }
>()("t3/cloud/CloudMintKeys") {}

const text = (bytes: Option.Option<Uint8Array>) =>
  Option.map(bytes, (value) => new TextDecoder().decode(value));

const make = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const httpClient = yield* HttpClient.HttpClient;
  const signature = yield* Signature.Signature;
  const digest = yield* Digest.Digest;
  const lastRefreshAt = yield* Ref.make<number | undefined>(undefined);
  const refreshLock = yield* Semaphore.make(1);
  const withCrypto = <A, E>(
    effect: Effect.Effect<A, E, Signature.Signature | Digest.Digest>,
  ): Effect.Effect<A, E> =>
    effect.pipe(
      Effect.provideService(Signature.Signature, signature),
      Effect.provideService(Digest.Digest, digest),
    );

  const readTrusted = Effect.gen(function* () {
    const pinned = text(
      yield* secrets.get(CLOUD_MINT_PUBLIC_KEY).pipe(Effect.orElseSucceed(Option.none)),
    );
    if (Option.isNone(pinned))
      return yield* new EnvironmentAuth.ServerAuthCloudMintPublicKeyMissingError({});
    const endorsed = text(
      yield* secrets.get(CLOUD_MINT_ENDORSED_KEYS).pipe(Effect.orElseSucceed(Option.none)),
    ).pipe(
      Option.flatMap(decodeEndorsedKeys),
      Option.getOrElse((): ReadonlyArray<RelayTrustedKey> => []),
    );
    return { pinned: pinned.value, endorsed };
  });

  // Follows endorsement chains from the trusted keys and persists any newly trusted key.
  const refresh = (issuer: string) =>
    refreshLock.withPermits(1)(
      Effect.gen(function* () {
        const now = (yield* DateTime.now).epochMilliseconds;
        const last = yield* Ref.get(lastRefreshAt);
        if (last !== undefined && now - last < REFRESH_INTERVAL_MS) return;
        yield* Ref.set(lastRefreshAt, now);
        const relayUrl = text(yield* secrets.get(RELAY_URL_SECRET));
        if (Option.isNone(relayUrl)) return;
        const { pinned, endorsed } = yield* readTrusted;
        const listed = yield* HttpClientRequest.get(
          `${relayUrl.value.replace(/\/+$/u, "")}${RELAY_CLOUD_MINT_KEYS_PATH}`,
        ).pipe(
          httpClient.execute,
          Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
          Effect.flatMap(HttpClientResponse.filterStatusOk),
          Effect.flatMap(HttpClientResponse.schemaBodyJson(RelayCloudMintKeysResponse)),
          Effect.timeout("10 seconds"),
        );
        const pinnedKid = yield* withCrypto(relayKeyId(pinned));
        const trusted: Array<RelayTrustedKey> = [
          { kid: pinnedKid, publicKey: pinned },
          ...endorsed,
        ];
        let added = true;
        while (added) {
          added = false;
          for (const key of listed.keys) {
            if (key.endorsement === undefined || trusted.some((entry) => entry.kid === key.kid)) {
              continue;
            }
            const accepted = yield* withCrypto(
              verifyRelayKeyEndorsement({ token: key.endorsement, issuer, trusted }),
            ).pipe(Effect.option);
            if (Option.isSome(accepted) && accepted.value.kid === key.kid) {
              trusted.push(accepted.value);
              added = true;
            }
          }
        }
        // A relink during the fetch resets trust, even when it pins the same key; keep its reset.
        const current = yield* readTrusted;
        const unchanged =
          current.pinned === pinned &&
          current.endorsed.length === endorsed.length &&
          current.endorsed.every((key, index) => key.kid === endorsed[index]?.kid);
        if (unchanged && trusted.length - 1 > endorsed.length) {
          yield* secrets.set(
            CLOUD_MINT_ENDORSED_KEYS,
            new TextEncoder().encode(yield* encodeEndorsedKeys(trusted.slice(1))),
          );
        }
      }).pipe(Effect.ignore({ log: true })),
    );

  const findKey = Effect.fn("CloudMintKeys.findKey")(function* (kid: string | undefined) {
    const { pinned, endorsed } = yield* readTrusted;
    // Tokens from relays that predate key ids are signed with the pinned key.
    if (kid === undefined) return Option.some(pinned);
    if (kid === (yield* withCrypto(relayKeyId(pinned)).pipe(Effect.orElseSucceed(() => "")))) {
      return Option.some(pinned);
    }
    return Option.map(
      Option.fromUndefinedOr(endorsed.find((key) => key.kid === kid)),
      (key) => key.publicKey,
    );
  });

  const verify: CloudMintKeys["Service"]["verify"] = Effect.fn("CloudMintKeys.verify")(
    function* (schema, input) {
      const kid = yield* readRelayJwtKeyId(input.token).pipe(Effect.option);
      if (Option.isNone(kid)) return Option.none();
      let publicKey = yield* findKey(kid.value);
      if (Option.isNone(publicKey)) {
        yield* refresh(input.issuer);
        publicKey = yield* findKey(kid.value);
      }
      if (Option.isNone(publicKey)) return Option.none();
      return yield* withCrypto(
        verifyRelayJwt(schema, { ...input, publicKey: publicKey.value }),
      ).pipe(Effect.option);
    },
  );

  return CloudMintKeys.of({ verify });
});

export const layer = Layer.effect(CloudMintKeys, make);

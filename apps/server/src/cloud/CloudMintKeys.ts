// Relay tokens are verified with the environment's current mint key set: the key pinned at link
// time (generation 0), then the keys of the newest relay key manifest it has followed. Each
// manifest is signed by a key of the set it replaces, and keys it omits are retired.
import { RELAY_CLOUD_MINT_KEYS_PATH } from "@t3tools/contracts/relay";
import {
  importRelayMintKey,
  MAX_RELAY_MINT_KEYS,
  RelayMintKey,
  readRelayJwtKeyId,
  relayMintKeyFromPem,
  verifyRelayJwt,
  verifyRelayKeyManifest,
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
import * as Stream from "effect/Stream";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import type * as Jwk from "effect/jose/Jwk";
import { HttpClient, HttpClientRequest, HttpClientResponse } from "effect/http";

import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import * as ServerSecretStore from "../auth/ServerSecretStore.ts";
import { CLOUD_MINT_KEY_MANIFEST, CLOUD_MINT_PUBLIC_KEY, RELAY_URL_SECRET } from "./config.ts";

// Unknown `kid`s reach public routes, so discovery is rate limited. The interval after a success
// also bounds how long a probe with a made-up `kid` can hold off discovery of a real successor.
const REFRESH_INTERVAL_MS = 60 * 1_000;
const FAILURE_BACKOFF_MS = 2_000;
// Proactive refreshes pick up successors and retirements published ahead of a signing cutover.
// The first verified token after start counts, so hosts that restart daily still refresh.
const PROACTIVE_REFRESH_MS = 24 * 60 * 60 * 1_000;
// Below the relay's webhook (8 s) and mint (10 s) budgets, since a request may wait on discovery.
const DISCOVERY_TIMEOUT = "3 seconds";
// Room for years of post-quantum manifests (~8-12 KB each); the relay trims with `after`.
const MAX_RESPONSE_BYTES = 1024 * 1024;
const MAX_MANIFESTS = 256;

// The followed manifest, bound to the pinned key it descends from so a relink discards it.
const StoredManifest = Schema.fromJsonString(
  Schema.Struct({
    root: Schema.String,
    generation: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
    keys: Schema.Array(RelayMintKey).check(
      Schema.isMinLength(1),
      Schema.isMaxLength(MAX_RELAY_MINT_KEYS),
    ),
  }),
);
const decodeStoredManifest = Schema.decodeUnknownOption(StoredManifest);
const encodeStoredManifest = Schema.encodeEffect(StoredManifest);
const encodeMintKey = Schema.encodeEffect(Schema.fromJsonString(RelayMintKey));
// Entries in other formats are skipped rather than failing the whole list.
const decodeKeysResponse = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ manifests: Schema.Array(Schema.Unknown) })),
);

const textDecoder = new TextDecoder();
const textEncoder = new TextEncoder();

interface KeySet {
  readonly root: string;
  readonly generation: number;
  readonly keys: ReadonlyArray<RelayMintKey>;
}

interface RefreshState {
  readonly root: string | undefined;
  readonly generation: number;
  readonly nextAttemptAt: number;
  readonly failures: number;
  readonly lastSuccessAt: number | undefined;
  readonly inFlight: boolean;
}

const initialRefreshState = (root: string | undefined, generation: number): RefreshState => ({
  root,
  generation,
  nextAttemptAt: 0,
  failures: 0,
  lastSuccessAt: undefined,
  inFlight: false,
});

/** `Unavailable`: the token names a key this environment cannot check right now; retry later. */
export type RelayProof<A> =
  | { readonly _tag: "Verified"; readonly claims: A }
  | { readonly _tag: "Rejected" }
  | { readonly _tag: "Unavailable" };

const rejected = { _tag: "Rejected" } as const;
const unavailable = { _tag: "Unavailable" } as const;

export const verifiedClaims = <A>(proof: RelayProof<A>): Option.Option<A> =>
  proof._tag === "Verified" ? Option.some(proof.claims) : Option.none();

class CloudMintKeyStateInvalidError extends Schema.TaggedError<CloudMintKeyStateInvalidError>()(
  "CloudMintKeyStateInvalidError",
  {},
) {}
const isCloudMintKeyStateInvalidError = Schema.is(CloudMintKeyStateInvalidError);

export class CloudMintKeys extends Context.Service<
  CloudMintKeys,
  {
    /**
     * Verifies a relay JWT with the linked environment's current mint keys. It fails only when no
     * mint key is installed.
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
    ) => Effect.Effect<RelayProof<A>, EnvironmentAuth.ServerAuthCloudMintPublicKeyMissingError>;
  }
>()("t3/cloud/CloudMintKeys") {}

const text = (bytes: Option.Option<Uint8Array>) =>
  Option.map(bytes, (value) => textDecoder.decode(value));

const make = Effect.gen(function* () {
  const secrets = yield* ServerSecretStore.ServerSecretStore;
  const httpClient = yield* HttpClient.HttpClient;
  const signature = yield* Signature.Signature;
  const digest = yield* Digest.Digest;
  const scope = yield* Effect.scope;
  const refreshState = yield* Ref.make(initialRefreshState(undefined, 0));
  const refreshLock = yield* Semaphore.make(1);
  // Parsed keys by their listing; a handful of entries, rebuilt only when the key set changes.
  const imported = new Map<string, Option.Option<Jwk.PublicKey>>();
  const pinnedKeys = new Map<string, RelayMintKey>();

  // Read failures propagate: treating an unreadable manifest as absent would revive retired keys.
  const readSecret = (name: string) => secrets.get(name).pipe(Effect.map(text));

  const describePinned = Effect.fn("CloudMintKeys.describePinned")(function* (pem: string) {
    const cached = pinnedKeys.get(pem);
    if (cached !== undefined) return cached;
    const key = yield* relayMintKeyFromPem(pem).pipe(Effect.provideService(Digest.Digest, digest));
    pinnedKeys.clear();
    pinnedKeys.set(pem, key);
    return key;
  });

  // The resolved set for the last secrets read, so steady-state verification parses nothing.
  let resolved:
    | { readonly pinned: string; readonly stored: Option.Option<string>; readonly set: KeySet }
    | undefined;

  const resolveKeys = Effect.fn("CloudMintKeys.resolveKeys")(function* (
    pinnedPem: string,
    storedText: Option.Option<string>,
  ) {
    if (Option.isSome(storedText)) {
      const stored = decodeStoredManifest(storedText.value);
      // Unreadable rotation state verifies nothing rather than reviving the pinned key.
      if (Option.isNone(stored)) return yield* new CloudMintKeyStateInvalidError();
      if (stored.value.root === pinnedPem) return stored.value satisfies KeySet;
    }
    const key = yield* describePinned(pinnedPem).pipe(Effect.option);
    return { root: pinnedPem, generation: 0, keys: Option.toArray(key) } satisfies KeySet;
  });

  const currentKeys = Effect.gen(function* () {
    // Manifest first, then pin: linking writes the new pin before clearing the manifest, and
    // unlinking removes the pin first, so this order never pairs an old pin with no manifest.
    const storedText = yield* readSecret(CLOUD_MINT_KEY_MANIFEST);
    const pinned = yield* readSecret(CLOUD_MINT_PUBLIC_KEY);
    if (Option.isNone(pinned)) {
      return yield* new EnvironmentAuth.ServerAuthCloudMintPublicKeyMissingError({});
    }
    if (
      resolved !== undefined &&
      resolved.pinned === pinned.value &&
      Option.getOrUndefined(resolved.stored) === Option.getOrUndefined(storedText)
    ) {
      return resolved.set;
    }
    const set = yield* resolveKeys(pinned.value, storedText);
    resolved = { pinned: pinned.value, stored: storedText, set };
    return set;
  });

  // Usable keys by `kid`; keys of algorithms this build does not implement are skipped.
  const usableBySet = new WeakMap<KeySet, ReadonlyMap<string, Jwk.PublicKey>>();
  const usableKeys = Effect.fn("CloudMintKeys.usableKeys")(function* (set: KeySet) {
    const known = usableBySet.get(set);
    if (known !== undefined) return known;
    const usable = new Map<string, Jwk.PublicKey>();
    for (const key of set.keys) {
      const cacheKey = yield* encodeMintKey(key).pipe(Effect.orElseSucceed(() => key.kid));
      let parsed = imported.get(cacheKey);
      if (parsed === undefined) {
        parsed = yield* importRelayMintKey(key).pipe(
          Effect.provideService(Digest.Digest, digest),
          Effect.orElseSucceed(Option.none<Jwk.PublicKey>),
        );
        if (imported.size > 32) imported.clear();
        imported.set(cacheKey, parsed);
      }
      if (Option.isSome(parsed)) usable.set(key.kid, parsed.value);
    }
    usableBySet.set(set, usable);
    return usable;
  });

  const fetchManifests = Effect.fn("CloudMintKeys.fetchManifests")(function* (
    relayUrl: string,
    after: number,
  ) {
    const response = yield* HttpClientRequest.get(
      `${relayUrl.replace(/\/+$/u, "")}${RELAY_CLOUD_MINT_KEYS_PATH}`,
    ).pipe(
      HttpClientRequest.setUrlParam("after", String(after)),
      httpClient.execute,
      Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
      Effect.flatMap(HttpClientResponse.filterStatusOk),
    );
    const declared = Number(response.headers["content-length"] ?? "0");
    if (!Number.isFinite(declared) || declared > MAX_RESPONSE_BYTES) {
      return yield* Effect.fail("key list too large");
    }
    // Counted while streaming: a chunked body has no length to check up front.
    const chunks: Array<Uint8Array> = [];
    let received = 0;
    yield* response.stream.pipe(
      Stream.runForEach((chunk) => {
        received += chunk.byteLength;
        if (received > MAX_RESPONSE_BYTES) return Effect.fail("key list too large" as const);
        chunks.push(chunk);
        return Effect.void;
      }),
    );
    const body = new Uint8Array(received);
    let offset = 0;
    for (const chunk of chunks) {
      body.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const decoded = yield* decodeKeysResponse(textDecoder.decode(body));
    if (decoded.manifests.length > MAX_MANIFESTS) return yield* Effect.fail("too many manifests");
    return decoded.manifests.filter((entry): entry is string => typeof entry === "string");
  });

  const persist = Effect.fn("CloudMintKeys.persist")(function* (start: KeySet, reached: KeySet) {
    if (reached.generation <= start.generation) return;
    // Never move backwards, and never attach this chain to a key pinned by a relink meanwhile.
    const current = yield* currentKeys;
    if (current.root !== reached.root || current.generation >= reached.generation) return;
    yield* secrets.set(
      CLOUD_MINT_KEY_MANIFEST,
      textEncoder.encode(yield* encodeStoredManifest(reached)),
    );
  });

  // A manifest whose implemented-algorithm keys do not import would leave nothing to verify with.
  const allSupportedKeysValid = Effect.fn("CloudMintKeys.allSupportedKeysValid")(function* (
    keys: ReadonlyArray<RelayMintKey>,
  ) {
    for (const key of keys) {
      const imported = yield* importRelayMintKey(key).pipe(
        Effect.provideService(Digest.Digest, digest),
        Effect.result,
      );
      if (imported._tag === "Failure") return false;
    }
    return true;
  });

  // Follows the relay's manifests from the current key set and persists the newest one reached.
  const refresh = (issuer: string) =>
    refreshLock.withPermits(1)(
      Effect.gen(function* () {
        const now = (yield* DateTime.now).epochMilliseconds;
        const start = yield* currentKeys;
        // A relink, even to the same key, starts discovery afresh.
        const state = yield* Ref.updateAndGet(refreshState, (current) =>
          current.root === start.root && current.generation <= start.generation
            ? { ...current, generation: start.generation }
            : initialRefreshState(start.root, start.generation),
        );
        if (now < state.nextAttemptAt) return;
        const relayUrl = yield* readSecret(RELAY_URL_SECRET);
        if (Option.isNone(relayUrl)) return;

        const outcome = yield* Effect.gen(function* () {
          const manifests = yield* fetchManifests(relayUrl.value, start.generation);
          let set: KeySet = start;
          for (const token of manifests) {
            const next = yield* verifyRelayKeyManifest({
              token,
              issuer,
              trusted: yield* usableKeys(set),
            }).pipe(Effect.provideService(Signature.Signature, signature), Effect.option);
            if (
              Option.isSome(next) &&
              next.value.generation > set.generation &&
              (yield* allSupportedKeysValid(next.value.keys))
            ) {
              set = { root: start.root, ...next.value };
            }
          }
          return set;
        }).pipe(Effect.timeout(DISCOVERY_TIMEOUT), Effect.result);

        // Persisting is part of the refresh: a failed write must be retried like a failed fetch.
        const persisted =
          outcome._tag === "Failure"
            ? outcome
            : yield* persist(start, outcome.success).pipe(Effect.result);
        if (persisted._tag === "Failure") {
          yield* Effect.logWarning("Cloud mint key discovery failed", persisted.failure);
          // Back off from when the attempt ended, or a slow failure would retry at once.
          const failedAt = (yield* DateTime.now).epochMilliseconds;
          yield* Ref.update(refreshState, (current) => ({
            ...current,
            failures: current.failures + 1,
            nextAttemptAt:
              failedAt + Math.min(REFRESH_INTERVAL_MS, FAILURE_BACKOFF_MS * 2 ** current.failures),
          }));
          return;
        }
        yield* Ref.update(refreshState, (current) => ({
          ...current,
          generation: outcome._tag === "Success" ? outcome.success.generation : current.generation,
          failures: 0,
          nextAttemptAt: now + REFRESH_INTERVAL_MS,
          lastSuccessAt: now,
        }));
      }).pipe(Effect.ignore({ log: true })),
    );

  const refreshInBackground = Effect.fn("CloudMintKeys.refreshInBackground")(function* (
    issuer: string,
  ) {
    const now = (yield* DateTime.now).epochMilliseconds;
    const start = yield* Ref.modify(refreshState, (current) =>
      current.inFlight ||
      (current.lastSuccessAt !== undefined && now - current.lastSuccessAt <= PROACTIVE_REFRESH_MS)
        ? [false, current]
        : [true, { ...current, inFlight: true }],
    );
    if (!start) return;
    yield* Effect.forkIn(
      refresh(issuer).pipe(
        Effect.ensuring(Ref.update(refreshState, (current) => ({ ...current, inFlight: false }))),
      ),
      scope,
    );
  });

  const verify: CloudMintKeys["Service"]["verify"] = Effect.fn("CloudMintKeys.verify")(
    function* (schema, input) {
      const kid = yield* readRelayJwtKeyId(input.token).pipe(Effect.option);
      if (Option.isNone(kid)) return rejected;
      const findKey = Effect.gen(function* () {
        const set = yield* currentKeys;
        const usable = yield* usableKeys(set);
        // Relays that predate key ids sign with the pinned key, trusted only until it is retired.
        if (kid.value === undefined) {
          return set.generation === 0
            ? Option.fromUndefinedOr(usable.values().next().value)
            : Option.none();
        }
        return Option.fromUndefinedOr(usable.get(kid.value));
      });
      // An unreadable or undecodable key store cannot check anything until it recovers.
      const lookup = findKey.pipe(
        Effect.map((key) => ({ key, storeFailed: false })),
        Effect.catchIf(
          (error) =>
            ServerSecretStore.isSecretStoreError(error) || isCloudMintKeyStateInvalidError(error),
          () => Effect.succeed({ key: Option.none<Jwk.PublicKey>(), storeFailed: true }),
        ),
      );
      let found = yield* lookup;
      if (Option.isNone(found.key) && !found.storeFailed && kid.value !== undefined) {
        yield* refresh(input.issuer);
        found = yield* lookup;
      }
      if (found.storeFailed) return unavailable;
      if (Option.isNone(found.key)) {
        // Unknown while discovery is failing means "cannot tell yet", not "forged".
        const { failures } = yield* Ref.get(refreshState);
        return kid.value !== undefined && failures > 0 ? unavailable : rejected;
      }
      const claims = yield* verifyRelayJwt(schema, { ...input, publicKey: found.key.value }).pipe(
        Effect.provideService(Signature.Signature, signature),
        Effect.option,
      );
      if (Option.isNone(claims)) return rejected;
      yield* refreshInBackground(input.issuer);
      return { _tag: "Verified", claims: claims.value } as const;
    },
  );

  return CloudMintKeys.of({ verify });
});

export const layer = Layer.effect(CloudMintKeys, make);

import * as CryptoError from "effect/crypto/CryptoError";
import type * as Digest from "effect/crypto/Digest";
import type * as Signature from "effect/crypto/Signature";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as JoseError from "effect/jose/JoseError";
import * as Jwk from "effect/jose/Jwk";
import * as Jws from "effect/jose/Jws";
import * as Jwt from "effect/jose/Jwt";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Schema from "effect/Schema";

export const RELAY_LINK_PROOF_TYP = "t3-env-link+jwt";
export const RELAY_MINT_REQUEST_TYP = "t3-cloud-mint+jwt";
export const RELAY_HEALTH_REQUEST_TYP = "t3-cloud-health+jwt";
export const RELAY_MINT_RESPONSE_TYP = "t3-env-mint+jwt";
export const RELAY_HEALTH_RESPONSE_TYP = "t3-env-health+jwt";
export const RELAY_ACTIVITY_PUBLISH_TYP = "t3-env-activity+jwt";
export const RELAY_MANAGED_TUNNEL_RECOVERY_TYP = "t3-env-managed-tunnel-recovery+jwt";
export const RELAY_HOOK_DELIVERY_TYP = "t3-relay-hook-delivery+jwt";
export const RELAY_HOST_REQUEST_TYP = "t3-env-host-request+jwt";
export const RELAY_HOOK_DELIVERY_HEADER = "x-t3-relay-delivery";
const RELAY_KEY_MANIFEST_TYP = "t3-relay-key-manifest+jwt";

export class RelayJwtError extends Schema.TaggedError<RelayJwtError>()("RelayJwtError", {
  operation: Schema.Literals(["sign", "verify", "decode"]),
  typ: Schema.optional(Schema.String),
  issuer: Schema.optional(Schema.String),
  audience: Schema.optional(Schema.String),
  cause: Schema.Defect(),
}) {
  override get message(): string {
    return this.typ === undefined
      ? `Failed to ${this.operation} relay JWT.`
      : `Failed to ${this.operation} relay JWT of type "${this.typ}".`;
  }

  /** The signature, issuer and audience held, but the verifier's clock puts the token out of its time window. */
  static isOutsideTimeWindow(error: RelayJwtError): boolean {
    if (!JoseError.isJoseError(error.cause)) return false;
    const { reason } = error.cause;
    return (
      reason._tag === "ClaimValidationFailed" &&
      (reason.reason === "expired" ||
        reason.reason === "notYetValid" ||
        reason.reason === "tooOld" ||
        reason.reason === "future")
    );
  }

  static diagnosticCode(error: RelayJwtError): string {
    if (JoseError.isJoseError(error.cause)) {
      const reason = error.cause.reason;
      return reason._tag === "ClaimValidationFailed"
        ? `${reason._tag}.${reason.claim}.${reason.reason}`
        : reason._tag;
    }
    return Schema.isSchemaError(error.cause) ? "SchemaError" : "unknown";
  }
}

export type RelayJwtClaims = Readonly<Record<string, Schema.Json>>;

export function normalizeRelayIssuer(value: string): string {
  return value.trim().replace(/\/+$/gu, "");
}

/** Reads claims without verifying them. Never authorize on the result. */
export const decodeRelayJwt = Effect.fn("relayJwt.decode")(function* (
  token: string,
): Effect.fn.Return<RelayJwtClaims, RelayJwtError> {
  const unverified = yield* Jwt.decodeUnverified(token).pipe(
    Effect.mapError((cause) => new RelayJwtError({ operation: "decode", cause })),
  );
  return unverified.claims;
});

function normalizePem(value: string): string {
  return value.replace(/\\n/gu, "\n").trim();
}

/** Parses a PKCS#8 PEM relay signing key once, for callers that sign repeatedly. */
export const importRelayPrivateKey = (pem: string) =>
  Jwk.importPkcs8(Redacted.make(normalizePem(pem)), "EdDSA");

/** Parses an SPKI PEM relay verification key once, for callers that verify repeatedly. */
export const importRelayPublicKey = (pem: string) => Jwk.importSpki(normalizePem(pem), "EdDSA");

// A parsed key carries its own algorithm, and a token must name that same one. PEM keys are EdDSA.
const requireRelayAlgorithm = <K extends Jwk.PrivateKey | Jwk.PublicKey>(key: K) =>
  key.algorithm === "EdDSA" || key.algorithm === "ML-DSA-65"
    ? Effect.succeed(key)
    : Effect.fail(new JoseError.JoseError({ reason: new JoseError.AlgorithmNotAllowed() }));

/** The RFC 7638 thumbprint relay JWTs carry as `kid`, so verifiers can pick from several keys. */
export const relayKeyId = (publicKey: string | Jwk.PublicKey) =>
  (typeof publicKey === "string"
    ? importRelayPublicKey(publicKey)
    : Effect.succeed(publicKey)
  ).pipe(Effect.flatMap((key) => Jwk.thumbprint(key)));

const decodeKeyIdHeader = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Struct({ kid: Schema.optional(Schema.String) })),
);

/**
 * Reads the `kid` header without verifying the token. Never authorize on the result. Only the
 * header segment is decoded, since the payload and signature are decoded again on verification.
 */
export const readRelayJwtKeyId = Effect.fn("relayJwt.readKeyId")(function* (
  token: string,
): Effect.fn.Return<string | undefined, RelayJwtError> {
  const fail = (cause: unknown) => new RelayJwtError({ operation: "decode", cause });
  const end = token.indexOf(".");
  if (end < 1) return yield* fail("not a compact JWS");
  const header = Base64Url.decodeString(token.slice(0, end));
  if (Result.isFailure(header)) return yield* fail(header.failure);
  const { kid } = yield* decodeKeyIdHeader(header.success).pipe(Effect.mapError(fail));
  return kid;
});

export const signRelayJwt = Effect.fn("relayJwt.sign")(function* (input: {
  readonly privateKey: string | Jwk.PrivateKey;
  readonly typ: string;
  readonly kid?: string | undefined;
  readonly payload: Readonly<Record<string, unknown>>;
}): Effect.fn.Return<string, RelayJwtError, Signature.Signature> {
  const privateKey = input.privateKey;
  const token = yield* (
    typeof privateKey === "string"
      ? importRelayPrivateKey(privateKey)
      : requireRelayAlgorithm(privateKey)
  ).pipe(
    Effect.flatMap((key) =>
      Jws.sign(new TextEncoder().encode(JSON.stringify(input.payload)), key, {
        typ: input.typ,
        ...(input.kid === undefined ? {} : { kid: input.kid }),
      }),
    ),
    Effect.mapError((cause) => new RelayJwtError({ operation: "sign", typ: input.typ, cause })),
  );
  return Redacted.value(token);
});

/** Verifies a relay JWT against the ambient `Clock` and decodes its claims. */
export const verifyRelayJwt = Effect.fn("relayJwt.verify")(function* <A>(
  schema: Schema.ConstraintDecoder<A>,
  input: {
    readonly publicKey: string | Jwk.PublicKey;
    readonly token: string;
    readonly typ: string;
    readonly issuer: string;
    readonly audience: string;
    readonly maxTokenAge?: Duration.Input;
  },
): Effect.fn.Return<A, RelayJwtError, Signature.Signature> {
  const publicKey = input.publicKey;
  const verified = yield* (
    typeof publicKey === "string"
      ? importRelayPublicKey(publicKey)
      : requireRelayAlgorithm(publicKey)
  ).pipe(
    Effect.flatMap((key) =>
      Jwt.verify(schema, input.token, key, {
        typ: input.typ,
        issuer: input.issuer,
        audience: input.audience,
        maxTokenAge: input.maxTokenAge ?? "5 minutes",
        clockTolerance: "60 seconds",
      }),
    ),
    Effect.mapError(
      (cause) =>
        new RelayJwtError({
          operation: "verify",
          typ: input.typ,
          issuer: input.issuer,
          audience: input.audience,
          cause,
        }),
    ),
  );
  return verified.claims;
});

/**
 * A relay mint verification key as listed in a key manifest. `alg` is the JOSE algorithm and `jwk`
 * the public key; `kid` is its RFC 7638 thumbprint. Verifiers skip algorithms they do not
 * implement, so a manifest may introduce a new key type before every verifier supports it.
 */
export const RelayMintKey = Schema.Struct({
  kid: Schema.String,
  alg: Schema.String,
  jwk: Schema.Record(Schema.String, Schema.Json),
});
export type RelayMintKey = typeof RelayMintKey.Type;

export const MAX_RELAY_MINT_KEYS = 8;

const RelayKeyManifestClaims = Schema.Struct({
  iss: Schema.String,
  gen: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
  keys: Schema.Array(RelayMintKey).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(MAX_RELAY_MINT_KEYS),
  ),
});
const decodeRelayKeyManifestClaims = Schema.decodeUnknownEffect(
  Schema.fromJsonString(RelayKeyManifestClaims),
);
const decodePublicJwk = Schema.decodeUnknownEffect(Jwk.PublicJwk);

/** Parses the SPKI PEM mint key a relay hands out when linking. The PEM names its own algorithm. */
export const importRelayMintPublicKey = (pem: string) =>
  importRelayPublicKey(pem).pipe(
    Effect.catch(() => Jwk.importSpki(normalizePem(pem), "ML-DSA-65")),
  );

/** Describes an SPKI PEM mint key the way manifests list it. */
export const relayMintKeyFromPem = Effect.fn("relayJwt.mintKeyFromPem")(function* (
  pem: string,
): Effect.fn.Return<RelayMintKey, JoseError.JoseError, Digest.Digest> {
  const key = yield* importRelayMintPublicKey(pem);
  const kid = yield* Jwk.thumbprint(key);
  if (key.jwk.kty === "AKP") {
    const { kty, alg, pub } = key.jwk;
    return { kid, alg, jwk: { kty, alg, pub } };
  }
  const { kty, crv, x } = key.jwk as { kty: string; crv: string; x: string };
  return { kid, alg: "EdDSA", jwk: { kty, crv, x } };
});

/** The mint key algorithms this runtime can verify, for a relay choosing which key to hand out. */
export const supportedRelayMintKeyAlgorithms = Jwk.generateKeyPair({
  algorithm: "ML-DSA-65",
}).pipe(
  Effect.match({
    onFailure: (): ReadonlyArray<string> => ["EdDSA"],
    onSuccess: () => ["EdDSA", "ML-DSA-65"],
  }),
);

/**
 * The token algorithm of each listed key algorithm. Ed25519 keys may be listed under the
 * polymorphic `EdDSA` or the fully specified `Ed25519` name; their tokens always use `EdDSA`.
 */
const MINT_KEY_ALGORITHMS: ReadonlyMap<string, Jwk.AsymmetricAlgorithm> = new Map([
  ["EdDSA", "EdDSA"],
  ["Ed25519", "EdDSA"],
  ["ML-DSA-65", "ML-DSA-65"],
]);

// Key imports report every failure as an invalid key; only the cause says the runtime lacks it.
const isUnsupportedByRuntime = (error: JoseError.JoseError) =>
  CryptoError.isCryptoError(error.cause) && error.cause.reason._tag === "Unsupported";

/**
 * Imports a listed key for verification. `None` means this build or its runtime does not implement
 * the key's algorithm; a supported key whose `kid` is not its thumbprint fails.
 */
export const importRelayMintKey = Effect.fn("relayJwt.importMintKey")(function* (
  key: RelayMintKey,
): Effect.fn.Return<Option.Option<Jwk.PublicKey>, RelayJwtError, Digest.Digest> {
  const fail = (cause: unknown) =>
    new RelayJwtError({ operation: "verify", typ: RELAY_KEY_MANIFEST_TYP, cause });
  // Checked for every algorithm, so a key this build cannot use still cannot contradict its listing.
  const { kid: jwkKid, alg: jwkAlg, ...material } = key.jwk;
  if (jwkKid !== undefined && jwkKid !== key.kid) return yield* fail("jwk kid disagrees");
  if (jwkAlg !== undefined && jwkAlg !== key.alg) return yield* fail("jwk alg disagrees");
  const algorithm = MINT_KEY_ALGORITHMS.get(key.alg);
  if (algorithm === undefined) return Option.none();
  // The token algorithm replaces the listed one: ML-DSA keys need it, and Ed25519 may be aliased.
  const jwk = yield* decodePublicJwk({ ...material, alg: algorithm }).pipe(Effect.mapError(fail));
  const parsed = yield* Jwk.importPublic(jwk, algorithm).pipe(
    Effect.asSome,
    Effect.catchIf(isUnsupportedByRuntime, () => Effect.succeedNone),
    Effect.mapError(fail),
  );
  if (Option.isNone(parsed)) return Option.none();
  const imported = parsed.value;
  const kid = yield* Jwk.thumbprint(imported).pipe(Effect.mapError(fail));
  if (kid !== key.kid) return yield* fail("kid is not the key's thumbprint");
  return Option.some(imported);
});

/**
 * Signs generation `generation` of the relay's key manifest: the complete set of keys environments
 * should trust from now on. It must be signed by a key of the generation it replaces.
 */
export const signRelayKeyManifest = Effect.fn("relayJwt.signKeyManifest")(function* (input: {
  readonly privateKey: string | Jwk.PrivateKey;
  readonly signerKid: string;
  readonly issuer: string;
  readonly generation: number;
  readonly keys: ReadonlyArray<RelayMintKey>;
}): Effect.fn.Return<string, RelayJwtError, Signature.Signature> {
  return yield* signRelayJwt({
    privateKey: input.privateKey,
    typ: RELAY_KEY_MANIFEST_TYP,
    kid: input.signerKid,
    payload: {
      iss: normalizeRelayIssuer(input.issuer),
      gen: input.generation,
      keys: input.keys,
    },
  });
});

/**
 * Verifies a key manifest signed by one of `trusted`, the verifier's current keys by `kid`.
 * Manifests do not expire; ordering comes from the generation the verifier persists.
 */
export const verifyRelayKeyManifest = Effect.fn("relayJwt.verifyKeyManifest")(function* (input: {
  readonly token: string;
  readonly issuer: string;
  readonly trusted: ReadonlyMap<string, Jwk.PublicKey>;
}): Effect.fn.Return<
  { readonly generation: number; readonly keys: ReadonlyArray<RelayMintKey> },
  RelayJwtError,
  Signature.Signature
> {
  const fail = (cause: unknown) =>
    new RelayJwtError({
      operation: "verify",
      typ: RELAY_KEY_MANIFEST_TYP,
      issuer: input.issuer,
      cause,
    });
  const signerKid = yield* readRelayJwtKeyId(input.token);
  const signer = signerKid === undefined ? undefined : input.trusted.get(signerKid);
  if (signer === undefined) return yield* fail("not signed by a trusted key");
  const verified = yield* Jws.verify(input.token, signer).pipe(Effect.mapError(fail));
  if (verified.protectedHeader.typ !== RELAY_KEY_MANIFEST_TYP) return yield* fail("unexpected typ");
  const claims = yield* decodeRelayKeyManifestClaims(
    new TextDecoder().decode(verified.payload),
  ).pipe(Effect.mapError(fail));
  if (claims.iss !== normalizeRelayIssuer(input.issuer)) return yield* fail("issuer mismatch");
  if (new Set(claims.keys.map((key) => key.kid)).size !== claims.keys.length) {
    return yield* fail("duplicate kid");
  }
  return { generation: claims.gen, keys: claims.keys };
});

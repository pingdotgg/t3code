import type * as Digest from "effect/crypto/Digest";
import type * as Signature from "effect/crypto/Signature";
import type * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as JoseError from "effect/jose/JoseError";
import * as Jwk from "effect/jose/Jwk";
import * as Jws from "effect/jose/Jws";
import * as Jwt from "effect/jose/Jwt";
import * as Redacted from "effect/Redacted";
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
const RELAY_KEY_ENDORSEMENT_TYP = "t3-relay-key-endorsement+jwt";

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

// A parsed key carries its own algorithm; relay JWTs are EdDSA only.
const requireEdDsa = <K extends Jwk.PrivateKey | Jwk.PublicKey>(key: K) =>
  key.algorithm === "EdDSA"
    ? Effect.succeed(key)
    : Effect.fail(new JoseError.JoseError({ reason: new JoseError.AlgorithmNotAllowed() }));

/** The RFC 7638 thumbprint relay JWTs carry as `kid`, so verifiers can pick from several keys. */
export const relayKeyId = (publicKey: string | Jwk.PublicKey) =>
  (typeof publicKey === "string"
    ? importRelayPublicKey(publicKey)
    : Effect.succeed(publicKey)
  ).pipe(Effect.flatMap((key) => Jwk.thumbprint(key)));

/** Reads the `kid` header without verifying the token. Never authorize on the result. */
export const readRelayJwtKeyId = Effect.fn("relayJwt.readKeyId")(function* (
  token: string,
): Effect.fn.Return<string | undefined, RelayJwtError> {
  const unverified = yield* Jwt.decodeUnverified(token).pipe(
    Effect.mapError((cause) => new RelayJwtError({ operation: "decode", cause })),
  );
  return unverified.protectedHeader.kid;
});

export const signRelayJwt = Effect.fn("relayJwt.sign")(function* (input: {
  readonly privateKey: string | Jwk.PrivateKey;
  readonly typ: string;
  readonly kid?: string | undefined;
  readonly payload: Readonly<Record<string, unknown>>;
}): Effect.fn.Return<string, RelayJwtError, Signature.Signature> {
  const privateKey = input.privateKey;
  const token = yield* (
    typeof privateKey === "string" ? importRelayPrivateKey(privateKey) : requireEdDsa(privateKey)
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

/** Verifies an EdDSA relay JWT against the ambient `Clock` and decodes its claims. */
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
    typeof publicKey === "string" ? importRelayPublicKey(publicKey) : requireEdDsa(publicKey)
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

/** A relay mint verification key, identified by its thumbprint. */
export interface RelayTrustedKey {
  readonly kid: string;
  /** SPKI PEM. */
  readonly publicKey: string;
}

const RelayKeyEndorsementClaims = Schema.Struct({
  iss: Schema.String,
  sub: Schema.String,
  publicKey: Schema.String,
  iat: Schema.Number,
});
const decodeRelayKeyEndorsementClaims = Schema.decodeUnknownEffect(
  Schema.fromJsonString(RelayKeyEndorsementClaims),
);

/**
 * Signs a statement, with an already-trusted key, that `publicKey` may also sign relay tokens.
 * Verifiers that pinned the endorsing key can then accept the new one without relinking.
 */
export const signRelayKeyEndorsement = Effect.fn("relayJwt.signKeyEndorsement")(function* (input: {
  readonly privateKey: string | Jwk.PrivateKey;
  readonly endorserKid: string;
  readonly issuer: string;
  readonly publicKey: string;
  readonly issuedAtEpochSeconds: number;
}): Effect.fn.Return<string, RelayJwtError, Signature.Signature | Digest.Digest> {
  const kid = yield* relayKeyId(input.publicKey).pipe(
    Effect.mapError(
      (cause) => new RelayJwtError({ operation: "sign", typ: RELAY_KEY_ENDORSEMENT_TYP, cause }),
    ),
  );
  return yield* signRelayJwt({
    privateKey: input.privateKey,
    typ: RELAY_KEY_ENDORSEMENT_TYP,
    kid: input.endorserKid,
    payload: {
      iss: normalizeRelayIssuer(input.issuer),
      sub: kid,
      publicKey: input.publicKey,
      iat: input.issuedAtEpochSeconds,
    },
  });
});

/**
 * Verifies an endorsement against the keys already trusted and returns the endorsed key.
 * Endorsements do not expire: retiring a key is the relay no longer signing with it.
 */
export const verifyRelayKeyEndorsement = Effect.fn("relayJwt.verifyKeyEndorsement")(
  function* (input: {
    readonly token: string;
    readonly issuer: string;
    readonly trusted: ReadonlyArray<RelayTrustedKey>;
  }): Effect.fn.Return<RelayTrustedKey, RelayJwtError, Signature.Signature | Digest.Digest> {
    const fail = (cause: unknown) =>
      new RelayJwtError({
        operation: "verify",
        typ: RELAY_KEY_ENDORSEMENT_TYP,
        issuer: input.issuer,
        cause,
      });
    const endorserKid = yield* readRelayJwtKeyId(input.token);
    const endorser = input.trusted.find((key) => key.kid === endorserKid);
    if (endorser === undefined) return yield* fail("unknown endorsing key");
    const key = yield* importRelayPublicKey(endorser.publicKey).pipe(Effect.mapError(fail));
    const verified = yield* Jws.verify(input.token, key).pipe(Effect.mapError(fail));
    if (verified.protectedHeader.typ !== RELAY_KEY_ENDORSEMENT_TYP) {
      return yield* fail("unexpected typ");
    }
    const claims = yield* decodeRelayKeyEndorsementClaims(
      new TextDecoder().decode(verified.payload),
    ).pipe(Effect.mapError(fail));
    if (claims.iss !== normalizeRelayIssuer(input.issuer)) return yield* fail("issuer mismatch");
    const kid = yield* relayKeyId(claims.publicKey).pipe(Effect.mapError(fail));
    if (kid !== claims.sub) return yield* fail("thumbprint mismatch");
    return { kid, publicKey: claims.publicKey };
  },
);

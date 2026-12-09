/**
 * ProxyIdentity - verifies the signed assertion an identity gateway adds to each request and maps
 * the person it names to their assignment on this machine. The raw assertion, its issuer and its
 * subject stay in this module; callers get an opaque principal and the scopes it was assigned.
 *
 * @module ProxyIdentity
 */
import type { AuthGrantScope } from "@t3tools/contracts";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Digest from "effect/crypto/Digest";
import * as Signature from "effect/crypto/Signature";
import * as DateTime from "effect/DateTime";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";
import type * as HttpServerRequest from "effect/http/HttpServerRequest";
import * as Base64Url from "effect/encoding/Base64Url";
import { Jwk } from "effect/jose";
import * as Result from "effect/Result";

import * as ManagedPolicy from "../policy/ManagedPolicy.ts";
import * as ProxySignIn from "../policy/proxySignIn.ts";
import * as PayloadSigner from "./PayloadSigner.ts";

const PRINCIPAL_SECRET_NAME = "proxy-principal-key";
// A start or issue time may run this far ahead of this machine's clock. Expiry gets no slack.
const CLOCK_DRIFT = Duration.seconds(30);
const KEY_LIFETIME_CAP = Duration.hours(1);
const KEY_FETCH_TIMEOUT = Duration.seconds(5);
// After the endpoint answers that it has no key under an id, other ids it has not served wait
// this long, so forged ids cannot drive requests. The price: a key that rotates in during that
// minute is refused until it ends. A key that rotates in at any other time is fetched at once.
const UNKNOWN_KEY_REFRESH_INTERVAL = Duration.minutes(1);
const FAILED_FETCH_BACKOFF = Duration.seconds(10);
const LABEL_MAX_LENGTH = 320;

/** No usable sign-in came with the request: the person signs in at the gateway again. */
export class ProxyAssertionRequiredError extends Schema.TaggedError<ProxyAssertionRequiredError>()(
  "ProxyAssertionRequiredError",
  { reason: Schema.Literals(["missing", "expired"]) },
) {
  override get message(): string {
    return `The identity gateway's assertion is ${this.reason}.`;
  }
}

/** The assertion is not one this server trusts, or names nobody assigned to this machine. */
export class ProxyIdentityDeniedError extends Schema.TaggedError<ProxyIdentityDeniedError>()(
  "ProxyIdentityDeniedError",
  {
    reason: Schema.Literals([
      "not_configured",
      "duplicate",
      "malformed",
      "algorithm",
      "header",
      "unknown_key",
      "signature",
      "claims",
      "unassigned",
    ]),
  },
) {
  override get message(): string {
    return `The identity gateway's assertion was refused (${this.reason}).`;
  }
}

/** The gateway's signing keys could not be fetched and none is cached. Nothing was decided. */
export class ProxyVerifierUnavailableError extends Schema.TaggedError<ProxyVerifierUnavailableError>()(
  "ProxyVerifierUnavailableError",
  { cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return "The identity gateway's signing keys are unavailable.";
  }
}

export const ProxyIdentityError = Schema.Union([
  ProxyAssertionRequiredError,
  ProxyIdentityDeniedError,
  ProxyVerifierUnavailableError,
]);
export type ProxyIdentityError = typeof ProxyIdentityError.Type;
export const isProxyIdentityError = Schema.is(ProxyIdentityError);

/** A person the gateway signed in who is assigned to this machine. */
export interface ProxyPrincipal {
  /** Opaque and local to this environment. */
  readonly principalId: string;
  /** The email the gateway signed, for display only. */
  readonly label?: string;
  readonly scopes: ReadonlyArray<AuthGrantScope>;
  /** What sessions for this person are issued under today; see `assignmentFingerprintInput`. */
  readonly policyFingerprint: string;
  /** The assertion's own expiry. No lease outlasts it. */
  readonly expiresAt: DateTime.Utc;
}

export class ProxyIdentity extends Context.Service<
  ProxyIdentity,
  {
    /** The trust in effect, or undefined when no gateway is configured. */
    readonly trust: ProxySignIn.ProxySignInTrust | undefined;
    /** The assigned person the gateway signed in on this request. */
    readonly identify: (
      request: HttpServerRequest.HttpServerRequest,
    ) => Effect.Effect<ProxyPrincipal, ProxyIdentityError>;
    /**
     * Whether a session bound to this principal and fingerprint could still be issued today.
     * False once the person is unassigned or their provider, origin or scopes changed.
     */
    readonly stillAssigned: (principalId: string, policyFingerprint: string) => boolean;
  }
>()("t3/auth/ProxyIdentity") {}

interface FetchedKeys {
  readonly keys: ReadonlyArray<Jwk.PublicKey>;
  readonly maxAge: Duration.Duration | undefined;
  /** A key set lists every current key, so keys it leaves out are gone. */
  readonly complete: boolean;
}

// A load balancer's key id becomes a path segment of its key URL, so no dots or slashes.
const KeyId = Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{1,128}$/));

/**
 * What an assertion's protected header may say. `signer`, `client`, `iss` and `exp` are a load
 * balancer's; AWS documents `exp` in quotes, so a string of digits decodes as seconds too.
 */
const ProtectedHeader = Schema.Struct({
  alg: Schema.String,
  kid: KeyId,
  signer: Schema.optionalKey(Schema.String),
  client: Schema.optionalKey(Schema.String),
  iss: Schema.optionalKey(Schema.String),
  exp: Schema.optionalKey(
    Schema.Union([Schema.Finite, Schema.FiniteFromString.check(Schema.isGreaterThanOrEqualTo(0))]),
  ),
});
type ProtectedHeader = typeof ProtectedHeader.Type;

interface Provider {
  readonly header: string;
  readonly algorithm: "ES256" | "RS256";
  /**
   * Whether segments may end in `=`. A load balancer pads them and signs the padded text, which
   * is why no stock JWT parser reads its assertions; every other provider sends them bare.
   */
  readonly paddedSegments: boolean;
  /**
   * Whether `iss` and `exp` may come from the signed protected header. A load balancer puts
   * them there and fills the payload with the identity provider's user claims.
   */
  readonly timesInHeader: boolean;
  readonly audience: string | undefined;
  /** Whether the protected header names this deployment, checked before any key is fetched. */
  readonly acceptsHeader: (header: ProtectedHeader) => boolean;
  readonly fetchKeys: (kid: string) => Effect.Effect<FetchedKeys, ProxyVerifierUnavailableError>;
  readonly label: (claims: typeof AssertionClaims.Type) => string | undefined;
}

const AssertionClaims = Schema.Struct({
  // Required of every provider but a load balancer, which may carry them in its header instead.
  iss: Schema.optionalKey(Schema.String),
  sub: Schema.String,
  exp: Schema.optionalKey(Schema.Number),
  aud: Schema.optionalKey(Schema.Union([Schema.String, Schema.Array(Schema.String)])),
  nbf: Schema.optionalKey(Schema.Number),
  iat: Schema.optionalKey(Schema.Number),
  email: Schema.optionalKey(Schema.Unknown),
  email_verified: Schema.optionalKey(Schema.Unknown),
});
const decodeAssertionClaims = Schema.decodeUnknownOption(Schema.fromJsonString(AssertionClaims));
const decodeProtectedHeader = Schema.decodeUnknownOption(Schema.fromJsonString(ProtectedHeader));

const decodeSegment = (segment: string, padded: boolean): Uint8Array | undefined => {
  const bare = padded ? segment.replace(/={1,2}$/, "") : segment;
  if (!/^[A-Za-z0-9_-]+$/.test(bare)) return undefined;
  const decoded = Base64Url.decode(bare);
  return Result.isSuccess(decoded) ? decoded.success : undefined;
};

const decodeText = (bytes: Uint8Array | undefined): string | undefined => {
  if (bytes === undefined) return undefined;
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return undefined;
  }
};

/** The parts of a compact assertion, unverified. The signing input is the text as it arrived. */
const parseAssertion = (assertion: string, padded: boolean) => {
  const [header, payload, signature, extra] = assertion.split(".");
  if (!header || !payload || !signature || extra !== undefined) return undefined;
  const protectedHeader = Option.getOrUndefined(
    decodeProtectedHeader(decodeText(decodeSegment(header, padded)) ?? ""),
  );
  const claimsText = decodeText(decodeSegment(payload, padded));
  const signatureBytes = decodeSegment(signature, padded);
  if (protectedHeader === undefined || claimsText === undefined || signatureBytes === undefined) {
    return undefined;
  }
  return {
    protectedHeader,
    claimsText,
    signature: signatureBytes,
    signingInput: new TextEncoder().encode(`${header}.${payload}`),
  };
};

const KeySetDocument = Schema.Struct({ keys: Schema.Array(Schema.Unknown) });
const decodeKeySetDocument = Schema.decodeUnknownEffect(Schema.fromJsonString(KeySetDocument));
const isPublicJwk = Schema.is(Jwk.PublicJwk);

/** How long an answer may be reused, or undefined when its endpoint does not say. */
const maxAgeOf = (cacheControl: string | undefined): Duration.Duration | undefined => {
  const directives = cacheControl ?? "";
  // Either one forbids reuse without asking again, whatever `max-age` says beside it.
  if (/(?:^|,)\s*no-(?:cache|store)\s*(?:,|$)/i.test(directives)) return Duration.zero;
  const seconds = /(?:^|,)\s*max-age=(\d+)/i.exec(directives)?.[1];
  return seconds === undefined ? undefined : Duration.seconds(Number(seconds));
};

const textLabel = (value: unknown): string | undefined => {
  if (typeof value !== "string") return undefined;
  const label = value.trim().slice(0, LABEL_MAX_LENGTH);
  return label.length > 0 ? label : undefined;
};

type KeyDocument = {
  /** Undefined when the endpoint has nothing at this address. */
  readonly body: string | undefined;
  readonly cacheControl: string | undefined;
};
type GetKeyDocument = (url: string) => Effect.Effect<KeyDocument, ProxyVerifierUnavailableError>;

const unavailable = (cause: unknown) => new ProxyVerifierUnavailableError({ cause });

/** Every key at a JWKS endpoint that imports for `algorithm`; a set can list keys for other uses. */
const fetchKeySet = Effect.fn("ProxyIdentity.fetchKeySet")(function* (
  get: GetKeyDocument,
  url: string,
  algorithm: "ES256" | "RS256",
) {
  const response = yield* get(url);
  if (response.body === undefined) return yield* new ProxyVerifierUnavailableError({});
  const document = yield* decodeKeySetDocument(response.body).pipe(Effect.mapError(unavailable));
  const keys = yield* Effect.forEach(document.keys, (jwk) =>
    isPublicJwk(jwk) ? Jwk.importPublic(jwk, algorithm).pipe(Effect.option) : Effect.succeedNone,
  );
  return {
    keys: keys.flatMap((key) => (Option.isSome(key) ? [key.value] : [])),
    maxAge: maxAgeOf(response.cacheControl),
    complete: true,
  } satisfies FetchedKeys;
});

/** The one key a load balancer publishes for `kid`, as PEM, in its own region. */
const fetchAlbKey = Effect.fn("ProxyIdentity.fetchAlbKey")(function* (
  get: GetKeyDocument,
  endpoint: string,
  kid: string,
) {
  const response = yield* get(`${endpoint}/${kid}`);
  // No key under this id is an answer, not an outage.
  if (response.body === undefined) {
    return { keys: [], maxAge: undefined, complete: false } satisfies FetchedKeys;
  }
  const key = yield* Jwk.importSpki(response.body, "ES256", { kid }).pipe(
    Effect.mapError(unavailable),
  );
  return {
    keys: [key],
    maxAge: maxAgeOf(response.cacheControl),
    complete: false,
  } satisfies FetchedKeys;
});

const makeProvider = (
  settings: ProxySignIn.ProxySignInTrust["provider"],
  get: GetKeyDocument,
): Provider => {
  switch (settings.kind) {
    case "aws-alb": {
      // arn:<partition>:elasticloadbalancing:<region>:...; the policy schema checked its shape
      // and admits only the partitions whose key endpoints AWS documents.
      const [, partition, , region] = settings.albArn.split(":");
      const endpoint =
        partition === "aws-us-gov"
          ? `https://s3-${region}.amazonaws.com/aws-elb-public-keys-prod-${region}`
          : `https://public-keys.auth.elb.${region}.amazonaws.com`;
      return {
        header: "x-amzn-oidc-data",
        algorithm: "ES256",
        paddedSegments: true,
        timesInHeader: true,
        audience: undefined,
        // The load balancer names itself, its identity provider and the app client in the header.
        acceptsHeader: (header) =>
          header.signer === settings.albArn &&
          header.client === settings.clientId &&
          header.iss === settings.issuer,
        fetchKeys: (kid) => fetchAlbKey(get, endpoint, kid),
        label: (claims) =>
          claims.email_verified === true || claims.email_verified === "true"
            ? textLabel(claims.email)
            : undefined,
      };
    }
    case "cloudflare-access": {
      const url = `https://${settings.teamDomain}/cdn-cgi/access/certs`;
      return {
        header: "cf-access-jwt-assertion",
        algorithm: "RS256",
        paddedSegments: false,
        timesInHeader: false,
        audience: settings.audience,
        acceptsHeader: () => true,
        fetchKeys: () => fetchKeySet(get, url, "RS256"),
        label: (claims) => textLabel(claims.email),
      };
    }
    case "google-iap":
      return {
        header: "x-goog-iap-jwt-assertion",
        algorithm: "ES256",
        paddedSegments: false,
        timesInHeader: false,
        audience: settings.audience,
        acceptsHeader: () => true,
        fetchKeys: () =>
          fetchKeySet(get, "https://www.gstatic.com/iap/verify/public_key-jwk", "ES256"),
        label: (claims) => textLabel(claims.email),
      };
  }
};

/**
 * Signing keys by key id. A fresh key answers from memory; otherwise one caller fetches while
 * the rest wait for its answer.
 */
const makeKeyCache = Effect.fnUntraced(function* (provider: Provider) {
  const lock = yield* Semaphore.make(1);
  const keys = new Map<string, { readonly key: Jwk.PublicKey; readonly freshUntil: number }>();
  let unknownKeyRefreshAt = 0;
  let unavailableUntil = 0;

  const fresh = (kid: string, now: number) => {
    const cached = keys.get(kid);
    return cached !== undefined && cached.freshUntil > now ? cached.key : undefined;
  };

  const refresh = Effect.fnUntraced(function* (kid: string) {
    const now = yield* Clock.currentTimeMillis;
    // Another caller may have fetched it while this one waited.
    const cached = fresh(kid, now);
    if (cached !== undefined) return cached;
    if (now < unavailableUntil) return yield* new ProxyVerifierUnavailableError({});
    if (!keys.has(kid) && now < unknownKeyRefreshAt) {
      return yield* new ProxyIdentityDeniedError({ reason: "unknown_key" });
    }
    const fetched = yield* provider.fetchKeys(kid).pipe(
      Effect.timeoutOrElse({
        duration: KEY_FETCH_TIMEOUT,
        orElse: () => Effect.fail(new ProxyVerifierUnavailableError({})),
      }),
      // Both waits below run from when the endpoint answered or gave up, so a slow fetch
      // does not use them up.
      Effect.tapError(() =>
        Effect.map(Clock.currentTimeMillis, (failedAt) => {
          unavailableUntil = failedAt + Duration.toMillis(FAILED_FETCH_BACKOFF);
        }),
      ),
    );
    const lifetime = Duration.min(fetched.maxAge ?? KEY_LIFETIME_CAP, KEY_LIFETIME_CAP);
    const freshUntil = now + Duration.toMillis(lifetime);
    if (fetched.complete) keys.clear();
    for (const [cachedKid, entry] of keys) {
      if (entry.freshUntil <= now && cachedKid !== kid) keys.delete(cachedKid);
    }
    for (const key of fetched.keys) {
      if (key.kid !== undefined) keys.set(key.kid, { key, freshUntil });
    }
    // Straight from the answer: one the endpoint marks uncacheable is still good for this request.
    const found = fetched.keys.find((key) => key.kid === kid);
    if (found !== undefined) return found;
    // The endpoint answered and has no such key: a forged id, or one it has withdrawn. Forget
    // any stale copy, so the next request for it waits out the interval like any unknown id.
    keys.delete(kid);
    unknownKeyRefreshAt =
      (yield* Clock.currentTimeMillis) + Duration.toMillis(UNKNOWN_KEY_REFRESH_INTERVAL);
    return yield* new ProxyIdentityDeniedError({ reason: "unknown_key" });
  });

  return Effect.fnUntraced(function* (kid: string) {
    return fresh(kid, yield* Clock.currentTimeMillis) ?? (yield* lock.withPermits(1)(refresh(kid)));
  });
});

const make = Effect.gen(function* () {
  const trust = (yield* ManagedPolicy.ManagedPolicy).proxySignIn;
  if (trust === undefined) {
    return ProxyIdentity.of({
      trust: undefined,
      identify: Effect.fn("ProxyIdentity.identify")(function* () {
        return yield* new ProxyIdentityDeniedError({ reason: "not_configured" });
      }),
      stillAssigned: () => false,
    });
  }
  // Optional so the CLI, which builds auth to edit the database and never sees a request, needs
  // no HTTP client. Without one, verification answers that the keys are unavailable.
  const http = yield* Effect.serviceOption(HttpClient.HttpClient);
  if (Option.isNone(http)) {
    yield* Effect.logDebug("Proxy sign-in has no HTTP client to fetch signing keys with.");
  }
  const signature = yield* Signature.Signature;
  const digest = yield* Digest.Digest;
  const principalSigner = yield* PayloadSigner.make(PRINCIPAL_SECRET_NAME);

  const get: GetKeyDocument = Effect.fn("ProxyIdentity.getKeyDocument")(
    function* (url) {
      if (Option.isNone(http)) return yield* new ProxyVerifierUnavailableError({});
      const response = yield* http.value.execute(HttpClientRequest.get(url));
      if (response.status === 404) return { body: undefined, cacheControl: undefined };
      if (response.status !== 200) return yield* new ProxyVerifierUnavailableError({});
      return { body: yield* response.text, cacheControl: response.headers["cache-control"] };
    },
    Effect.mapError((cause) =>
      cause._tag === "ProxyVerifierUnavailableError" ? cause : unavailable(cause),
    ),
    // Keys come from the configured endpoint only, never from wherever it points.
    Effect.provideService(FetchHttpClient.RequestInit, { redirect: "error" }),
    Effect.provideService(HttpClient.TracerPropagationEnabled, false),
  );
  const provider = makeProvider(trust.provider, get);
  const resolveKey = yield* makeKeyCache(provider);

  // Length-delimited, so no issuer and subject pair can spell another pair's input.
  const principalIdOf = (subject: string) =>
    principalSigner
      .sign(`${trust.issuer.length}:${trust.issuer}${subject.length}:${subject}`)
      .pipe(Effect.orDie);
  const fingerprintOf = (subject: string) =>
    digest
      .digest(
        Digest.sha256,
        new TextEncoder().encode(ProxySignIn.assignmentFingerprintInput(trust, subject)),
      )
      .pipe(Effect.map(Hex.encode), Effect.orDie);
  const assigned = new Map<
    string,
    {
      readonly principalId: string;
      readonly policyFingerprint: string;
      readonly scopes: ReadonlyArray<AuthGrantScope>;
    }
  >();
  for (const [subject, scopes] of trust.assignments) {
    assigned.set(subject, {
      principalId: yield* principalIdOf(subject),
      policyFingerprint: yield* fingerprintOf(subject),
      scopes,
    });
  }
  const fingerprintByPrincipal = new Map(
    [...assigned.values()].map((entry) => [entry.principalId, entry.policyFingerprint]),
  );

  const identify: ProxyIdentity["Service"]["identify"] = Effect.fn("ProxyIdentity.identify")(
    function* (request) {
      const assertion = request.headers[provider.header];
      if (assertion === undefined || assertion.trim().length === 0) {
        return yield* new ProxyAssertionRequiredError({ reason: "missing" });
      }
      // Node joins a repeated header with a comma, which no compact JWT contains.
      if (assertion.includes(",")) {
        return yield* new ProxyIdentityDeniedError({ reason: "duplicate" });
      }
      const parsed = parseAssertion(assertion, provider.paddedSegments);
      if (parsed === undefined) return yield* new ProxyIdentityDeniedError({ reason: "malformed" });
      const header = parsed.protectedHeader;
      // The algorithm is the provider's own, never the token's choice.
      if (header.alg !== provider.algorithm) {
        return yield* new ProxyIdentityDeniedError({ reason: "algorithm" });
      }
      if (!provider.acceptsHeader(header)) {
        return yield* new ProxyIdentityDeniedError({ reason: "header" });
      }
      const key = yield* resolveKey(header.kid);
      const signed = yield* signature
        .verify(key.key, parsed.signature, parsed.signingInput)
        .pipe(Effect.orElseSucceed(() => false));
      if (!signed) return yield* new ProxyIdentityDeniedError({ reason: "signature" });
      const claims = Option.getOrUndefined(decodeAssertionClaims(parsed.claimsText));
      if (claims === undefined) return yield* new ProxyIdentityDeniedError({ reason: "claims" });
      const now = yield* Clock.currentTimeMillis;
      const audiences = typeof claims.aud === "string" ? [claims.aud] : (claims.aud ?? []);
      const startsAt = Math.max(claims.nbf ?? 0, claims.iat ?? 0) * 1_000;
      // The header is signed with the payload, so either may name the issuer and the expiry.
      // Whatever is present must agree with the provider, and the earliest expiry holds.
      const headerIssuer = provider.timesInHeader ? header.iss : undefined;
      const headerExpiry = provider.timesInHeader ? header.exp : undefined;
      const issuers = [claims.iss, headerIssuer].filter((issuer) => issuer !== undefined);
      const expiries = [claims.exp, headerExpiry].filter((expiry) => expiry !== undefined);
      if (
        issuers.length === 0 ||
        issuers.some((issuer) => issuer !== trust.issuer) ||
        expiries.length === 0 ||
        (provider.audience !== undefined && !audiences.includes(provider.audience)) ||
        startsAt > now + Duration.toMillis(CLOCK_DRIFT)
      ) {
        return yield* new ProxyIdentityDeniedError({ reason: "claims" });
      }
      const expiresAtMillis = Math.min(...expiries) * 1_000;
      // The drift allowance above is for start times; a signed expiry is the end.
      if (expiresAtMillis <= now) {
        return yield* new ProxyAssertionRequiredError({ reason: "expired" });
      }
      const expiresAt = DateTime.make(expiresAtMillis);
      if (Option.isNone(expiresAt)) {
        return yield* new ProxyIdentityDeniedError({ reason: "claims" });
      }
      const assignment = assigned.get(claims.sub);
      if (assignment === undefined) {
        return yield* new ProxyIdentityDeniedError({ reason: "unassigned" });
      }
      const label = provider.label(claims);
      return {
        principalId: assignment.principalId,
        ...(label === undefined ? {} : { label }),
        scopes: assignment.scopes,
        policyFingerprint: assignment.policyFingerprint,
        expiresAt: expiresAt.value,
      } satisfies ProxyPrincipal;
    },
  );

  return ProxyIdentity.of({
    trust,
    identify,
    stillAssigned: (principalId, policyFingerprint) =>
      fingerprintByPrincipal.get(principalId) === policyFingerprint,
  });
});

export const layer = Layer.effect(ProxyIdentity, make);

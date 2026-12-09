// @effect-diagnostics-next-line nodeBuiltinImport:off -- Effect's Crypto has no generateKeyPairSync or sign.
import * as NodeCrypto from "node:crypto";

import type { ManagedPolicyDocument, ManagedProxySignIn } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpClient, HttpClientResponse } from "effect/http";

export const GATEWAY_ORIGIN = "https://box.example.com";

const ALB_ARN =
  "arn:aws:elasticloadbalancing:us-east-1:123456789012:loadbalancer/app/example/0123456789abcdef";
const GOVCLOUD_ALB_ARN =
  "arn:aws-us-gov:elasticloadbalancing:us-gov-west-1:123456789012:loadbalancer/app/example/0123456789abcdef";
const ALB_ISSUER = "https://cognito-idp.us-east-1.amazonaws.com/us-east-1_Example";
const ALB_CLIENT_ID = "exampleclient";
const CLOUDFLARE_TEAM = "example.cloudflareaccess.com";
const CLOUDFLARE_AUDIENCE = "4714c1358e65fe4b408ad6d432a5f878f08194bdb4752441fd56faefa9b2b6f2";
const IAP_AUDIENCE = "/projects/123456789012/global/backendServices/9876543210";

type Kind = ManagedProxySignIn["provider"]["kind"];

/**
 * A stand-in identity gateway: signs assertions in one provider's layout and answers that
 * provider's key endpoint, counting every fetch.
 */
export const makeGateway = (kind: Kind, options?: { readonly govCloud?: boolean }) => {
  const albArn = options?.govCloud === true ? GOVCLOUD_ALB_ARN : ALB_ARN;
  // Where AWS publishes a load balancer's keys: one host per region, or a bucket in GovCloud.
  const albKeyEndpoint =
    options?.govCloud === true
      ? "https://s3-us-gov-west-1.amazonaws.com/aws-elb-public-keys-prod-us-gov-west-1/"
      : "https://public-keys.auth.elb.us-east-1.amazonaws.com/";
  const rsa = kind === "cloudflare-access";
  const generate = () => {
    const pair = rsa
      ? NodeCrypto.generateKeyPairSync("rsa", { modulusLength: 2048 })
      : NodeCrypto.generateKeyPairSync("ec", { namedCurve: "P-256" });
    return { ...pair, kid: NodeCrypto.randomUUID() };
  };
  let key = generate();
  // Rotated keys stay published, as providers keep the previous key for a while.
  const published = new Map<string, NodeCrypto.KeyObject>([[key.kid, key.publicKey]]);
  const fetches: Array<string> = [];
  let available = true;
  let cacheControl = "max-age=86400";
  let duringFetch: Effect.Effect<void> = Effect.void;

  const provider: ManagedProxySignIn["provider"] =
    kind === "aws-alb"
      ? { kind, albArn, issuer: ALB_ISSUER, clientId: ALB_CLIENT_ID }
      : kind === "cloudflare-access"
        ? { kind, teamDomain: CLOUDFLARE_TEAM, audience: CLOUDFLARE_AUDIENCE }
        : { kind, audience: IAP_AUDIENCE };
  const header =
    kind === "aws-alb"
      ? "x-amzn-oidc-data"
      : kind === "cloudflare-access"
        ? "cf-access-jwt-assertion"
        : "x-goog-iap-jwt-assertion";
  const issuer =
    kind === "aws-alb"
      ? ALB_ISSUER
      : kind === "cloudflare-access"
        ? `https://${CLOUDFLARE_TEAM}`
        : "https://cloud.google.com/iap";

  // A load balancer pads its base64url segments, which no other provider does.
  const encode = (value: Buffer) => {
    const text = value.toString("base64url");
    return kind === "aws-alb" ? text.padEnd(Math.ceil(text.length / 4) * 4, "=") : text;
  };
  const jwks = () =>
    JSON.stringify({
      keys: [...published].map(([kid, publicKey]) => ({
        ...publicKey.export({ format: "jwk" }),
        kid,
        alg: rsa ? "RS256" : "ES256",
        use: "sig",
      })),
    });
  const respond = (url: string): string | undefined => {
    if (kind === "aws-alb") {
      if (!url.startsWith(albKeyEndpoint)) return undefined;
      return published
        .get(url.slice(albKeyEndpoint.length))
        ?.export({ type: "spki", format: "pem" })
        .toString();
    }
    const endpoint =
      kind === "cloudflare-access"
        ? `https://${CLOUDFLARE_TEAM}/cdn-cgi/access/certs`
        : "https://www.gstatic.com/iap/verify/public_key-jwk";
    return url === endpoint ? jwks() : undefined;
  };

  return {
    provider,
    header,
    fetches,
    /** Signs with a new key from now on; the old key stays published. */
    rotate: () => {
      key = generate();
      published.set(key.kid, key.publicKey);
    },
    setAvailable: (value: boolean) => {
      available = value;
    },
    /** Stops publishing the key in use, as a provider does once it retires one. */
    withdraw: () => {
      published.delete(key.kid);
    },
    /** Runs while the key endpoint is answering, such as time passing during a slow fetch. */
    setDuringFetch: (effect: Effect.Effect<void>) => {
      duringFetch = effect;
    },
    /** The `Cache-Control` the key endpoint answers with. */
    setCacheControl: (value: string) => {
      cacheControl = value;
    },
    /** An assertion for `sub` at `now`, valid for five minutes unless `expiresInSeconds` says. */
    sign: (input: {
      readonly sub: string;
      readonly now: number;
      readonly expiresInSeconds?: number;
      readonly email?: string;
      readonly header?: Readonly<Record<string, unknown>>;
      readonly claims?: Readonly<Record<string, unknown>>;
      /** Signs with a key the gateway never published under this id. */
      readonly forgedKid?: string;
      /**
       * The layout AWS documents for a load balancer: issuer and expiry only in the signed
       * header, and nothing but the identity provider's user claims in the payload.
       */
      readonly userInfoOnly?: boolean;
    }) => {
      const iat = Math.floor(input.now / 1_000);
      const exp = iat + (input.expiresInSeconds ?? 300);
      const signingKey =
        input.forgedKid === undefined ? key : { ...generate(), kid: input.forgedKid };
      const protectedHeader = {
        typ: "JWT",
        alg: rsa ? "RS256" : "ES256",
        kid: signingKey.kid,
        ...(kind === "aws-alb"
          ? { iss: ALB_ISSUER, client: ALB_CLIENT_ID, signer: albArn, exp }
          : {}),
        ...input.header,
      };
      const claims = {
        sub: input.sub,
        ...(input.userInfoOnly === true ? {} : { iss: issuer, exp }),
        ...(kind === "aws-alb"
          ? { email: input.email ?? `${input.sub}@example.com`, email_verified: "true" }
          : { iat, aud: kind === "google-iap" ? IAP_AUDIENCE : [CLOUDFLARE_AUDIENCE] }),
        ...(kind === "aws-alb" ? {} : { email: input.email ?? `${input.sub}@example.com` }),
        ...input.claims,
      };
      const signingInput = `${encode(Buffer.from(JSON.stringify(protectedHeader)))}.${encode(
        Buffer.from(JSON.stringify(claims)),
      )}`;
      const signature = NodeCrypto.sign(
        "sha256",
        Buffer.from(signingInput),
        rsa ? signingKey.privateKey : { key: signingKey.privateKey, dsaEncoding: "ieee-p1363" },
      );
      return `${signingInput}.${encode(signature)}`;
    },
    layerHttp: Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make((request) =>
        Effect.suspend(() => duringFetch).pipe(
          Effect.andThen(
            Effect.sync(() => {
              fetches.push(request.url);
              const body = available ? respond(request.url) : undefined;
              return HttpClientResponse.fromWeb(
                request,
                body === undefined
                  ? new Response("unavailable", { status: available ? 404 : 503 })
                  : new Response(body, { status: 200, headers: { "cache-control": cacheControl } }),
              );
            }),
          ),
        ),
      ),
    ),
  };
};

export type Gateway = ReturnType<typeof makeGateway>;

/** A policy that trusts `gateway`: alice gets the standard grant, bob may only read. */
export const proxySignInPolicy = (
  gateway: Gateway,
  overrides?: Partial<ManagedProxySignIn>,
): ManagedPolicyDocument => ({
  schemaVersion: 1,
  organization: "Example Engineering",
  limits: {
    proxySignIn: {
      mode: "optional",
      publicOrigin: GATEWAY_ORIGIN,
      provider: gateway.provider,
      assignments: [
        { sub: "alice", grant: "standard" },
        { sub: "bob", grant: ["orchestration:read"] },
      ],
      ...overrides,
    },
  },
});

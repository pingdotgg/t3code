import * as Cloudflare from "@alchemy.run/cloudflare";
import { EnvironmentId } from "@t3tools/contracts";
import type { SandboxBackupCredentials } from "@t3tools/contracts/sandbox";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Hex from "effect/encoding/Hex";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";

/**
 * Every account's sandbox backups, each under its own `<environmentId>/` prefix. Retained across
 * stack teardowns so account workspaces are not lost on redeploys.
 */
export const PlanaSandboxBackups = Cloudflare.R2.Bucket("PlanaSandboxBackups", {
  jurisdiction: "eu",
}).pipe(RemovalPolicy.retain());

const CREDENTIALS_TTL_SECONDS = 3600;
const TOKEN_DOMAIN = "sandbox-backup-v1:";
const encoder = new TextEncoder();
const decodeEnvironmentId = Schema.decodeUnknownOption(EnvironmentId);
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const importHmacKey = (secret: string, usages: ReadonlyArray<KeyUsage>) =>
  Effect.promise(() =>
    crypto.subtle.importKey(
      "raw",
      encoder.encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      [...usages],
    ),
  );

const hmacSign = (key: string, data: string) =>
  importHmacKey(key, ["sign"]).pipe(
    Effect.flatMap((cryptoKey) =>
      Effect.promise(() => crypto.subtle.sign("HMAC", cryptoKey, encoder.encode(data))),
    ),
    Effect.map((buf) => new Uint8Array(buf)),
  );

const hmacVerify = (key: string, signature: Uint8Array, data: string) =>
  importHmacKey(key, ["verify"]).pipe(
    Effect.flatMap((cryptoKey) =>
      Effect.promise(() =>
        crypto.subtle.verify(
          "HMAC",
          cryptoKey,
          new Uint8Array(signature),
          encoder.encode(data),
        ),
      ),
    ),
  );

/**
 * Names the one account whose backups a sandbox may reach: `<environmentId>.<HMAC>`. Derived
 * deterministically so a sandbox's env stays identical across concurrent creates.
 */
export const signSandboxBackupToken = Effect.fn("SandboxBackup.signToken")(function* (
  key: Redacted.Redacted<string>,
  environmentId: EnvironmentId,
) {
  const signature = yield* hmacSign(Redacted.value(key), `${TOKEN_DOMAIN}${environmentId}`);
  return `${environmentId}.${Hex.encode(signature)}`;
});

/** The environment id a token was signed for, or undefined when the signature doesn't match. */
export const verifySandboxBackupToken = Effect.fn("SandboxBackup.verifyToken")(function* (
  key: Redacted.Redacted<string>,
  token: string,
) {
  const dot = token.lastIndexOf(".");
  const tag = Hex.decode(token.slice(dot + 1));
  if (dot <= 0 || Result.isFailure(tag)) return undefined;
  const environmentId = decodeEnvironmentId(token.slice(0, dot));
  if (Option.isNone(environmentId)) return undefined;
  const secret = Redacted.value(key);
  const valid = yield* hmacVerify(secret, tag.success, `${TOKEN_DOMAIN}${environmentId.value}`);
  // Accept legacy tokens signed over bare environmentId for already-provisioned sandboxes.
  const validLegacy = valid
    ? false
    : yield* hmacVerify(secret, tag.success, environmentId.value);
  return valid || validLegacy ? environmentId.value : undefined;
});

/**
 * R2 temporary credentials signed locally with the parent key, limited to `prefix`.
 * https://developers.cloudflare.com/r2/api/s3/temporary-credentials/
 */
export const mintSandboxBackupCredentials = Effect.fn("SandboxBackup.mintPrefixCredentials")(
  function* (
    parent: Cloudflare.R2.S3CredentialsValue,
    prefix: string,
    now: number,
  ): Effect.fn.Return<SandboxBackupCredentials> {
    const host = new URL(parent.endpoint).hostname;
    const iat = Math.floor(now / 1000);
    const claims = {
      bucket: parent.bucketName,
      scope: "object-read-write",
      paths: { prefixPaths: [prefix], objectPaths: [] },
      sub: host.split(".")[0],
      iss: parent.accessKeyId,
      aud: host,
      iat,
      exp: iat + CREDENTIALS_TTL_SECONDS,
    };
    const unsigned = `${Base64Url.encode(encodeJson({ alg: "HS256", typ: "JWT" }))}.${Base64Url.encode(encodeJson(claims))}`;
    const signature = yield* hmacSign(parent.secretAccessKey, unsigned);
    const jwt = `${unsigned}.${Base64Url.encode(signature)}`;
    const digest = yield* Effect.promise(() =>
      crypto.subtle.digest("SHA-256", encoder.encode(jwt)),
    );
    const secretHex = Hex.encode(new Uint8Array(digest));
    return {
      AccessKeyId: parent.accessKeyId,
      SecretAccessKey: secretHex,
      Token: Base64.encode(`jwt/${jwt}`),
      Expiration: DateTime.formatIso(DateTime.makeUnsafe((iat + CREDENTIALS_TTL_SECONDS) * 1000)),
      Bucket: parent.bucketName,
      Endpoint: parent.endpoint,
      Prefix: prefix,
    };
  },
);

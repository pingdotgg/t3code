import * as Cloudflare from "@alchemy.run/cloudflare";
import { verifySandboxBackupToken } from "@t3tools/sandbox-core/bootstrap/sandboxBackup";
import * as Alchemy from "alchemy";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Hex from "effect/encoding/Hex";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import { HttpServerRequest } from "effect/http/HttpServerRequest";
import * as HttpServerResponse from "effect/http/HttpServerResponse";

/**
 * Every account's sandbox backups, each under its own `<environmentId>/` prefix. A teardown must
 * never take it. The policy sits here because the Worker's init registers the bucket first.
 */
export const PlanaSandboxBackups = Cloudflare.R2.Bucket("PlanaSandboxBackups", {
  jurisdiction: "eu",
}).pipe(RemovalPolicy.retain());

const CREDENTIALS_TTL_SECONDS = 3600;

const encoder = new TextEncoder();

/**
 * R2 temporary credentials signed locally with the parent key, limited to `prefix`.
 * https://developers.cloudflare.com/r2/api/s3/temporary-credentials/
 */
const mintPrefixCredentials = async (
  parent: Cloudflare.R2.S3CredentialsValue,
  prefix: string,
  now: number,
) => {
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
  const unsigned = `${Base64Url.encode(JSON.stringify({ alg: "HS256", typ: "JWT" }))}.${Base64Url.encode(JSON.stringify(claims))}`;
  const key = await crypto.subtle.importKey(
    "raw",
    encoder.encode(parent.secretAccessKey),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const signature = await crypto.subtle.sign("HMAC", key, encoder.encode(unsigned));
  const jwt = `${unsigned}.${Base64Url.encode(new Uint8Array(signature))}`;
  const secret = await crypto.subtle.digest("SHA-256", encoder.encode(jwt));
  return {
    AccessKeyId: parent.accessKeyId,
    SecretAccessKey: Hex.encode(new Uint8Array(secret)),
    Token: btoa(`jwt/${jwt}`),
    Expiration: DateTime.formatIso(DateTime.makeUnsafe((iat + CREDENTIALS_TTL_SECONDS) * 1000)),
  };
};

export class SandboxBackupApi extends Cloudflare.Worker<SandboxBackupApi, {}>()(
  "PlanaSandboxBackupApi",
) {}

/**
 * Answers a sandbox's `start-t3` in the AWS container-credentials shape Litestream and rclone
 * read, plus the bucket, endpoint and prefix to use. The token names the account, so a sandbox
 * gets credentials for its own prefix only; the parent key never leaves this Worker.
 */
export const layer = SandboxBackupApi.make(
  Alchemy.Stack.pipe(
    Effect.map(({ stage }) => ({
      name: stage === "prod" ? "plana-sandbox-backup" : `plana-sandbox-backup-${stage}`,
      main: import.meta.filename,
      compatibility: { date: "2026-09-11", flags: ["nodejs_compat"] },
      // The Authorization header is the sandbox's token, so no invocation logs.
      observability: { enabled: true, logs: { enabled: true, invocationLogs: false } },
    })),
  ),
  Effect.gen(function* () {
    const parent = yield* Cloudflare.R2.S3Credentials(PlanaSandboxBackups, {
      access: "read-write",
    });
    // Optional like in sandboxWake.ts, so the stack deploys without backups configured.
    const tokenKey = Option.filter(
      yield* Config.option(Config.Redacted("PLANA_SANDBOX_BACKUP_KEY")),
      (value) => Redacted.value(value).trim().length > 0,
    );
    return {
      fetch: Effect.gen(function* () {
        if (Option.isNone(tokenKey)) {
          return HttpServerResponse.text("backups are not configured", { status: 503 });
        }
        const request = yield* HttpServerRequest;
        const environmentId = yield* verifySandboxBackupToken(
          tokenKey.value,
          request.headers.authorization ?? "",
        );
        if (environmentId === undefined) {
          return HttpServerResponse.text("unknown sandbox", { status: 403 });
        }
        const s3 = yield* parent;
        const prefix = `${environmentId}/`;
        const now = yield* Clock.currentTimeMillis;
        const credentials = yield* Effect.promise(() => mintPrefixCredentials(s3, prefix, now));
        return yield* HttpServerResponse.json({
          ...credentials,
          Bucket: s3.bucketName,
          Endpoint: s3.endpoint,
          Prefix: prefix,
        });
      }),
    };
  }),
);

export default layer;

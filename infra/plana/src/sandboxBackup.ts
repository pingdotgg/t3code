import * as Cloudflare from "@alchemy.run/cloudflare";
import type { SandboxBackupCredentials } from "@t3tools/contracts/sandbox";
import { verifySandboxBackupToken } from "@t3tools/sandbox-core/bootstrap/sandboxBackup";
import * as Alchemy from "alchemy";
import * as RemovalPolicy from "alchemy/RemovalPolicy";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Digest from "effect/crypto/Digest";
import * as Mac from "effect/crypto/Mac";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Base64 from "effect/encoding/Base64";
import * as Base64Url from "effect/encoding/Base64Url";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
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
const encodeJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));

const layerCrypto = Layer.merge(
  Digest.layerWebCrypto,
  Mac.layerWebCrypto.pipe(Layer.provide(SecureRandom.layerWebCrypto)),
);

/**
 * R2 temporary credentials signed locally with the parent key, limited to `prefix`.
 * https://developers.cloudflare.com/r2/api/s3/temporary-credentials/
 */
const mintPrefixCredentials = Effect.fn("SandboxBackup.mintPrefixCredentials")(function* (
  parent: Cloudflare.R2.S3CredentialsValue,
  prefix: string,
  now: number,
) {
  const mac = yield* Mac.Mac;
  const digest = yield* Digest.Digest;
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
  const key = yield* Mac.key(Mac.hmacSha256, encoder.encode(parent.secretAccessKey)).pipe(
    Effect.orDie,
  );
  const signature = yield* mac.sign(key, encoder.encode(unsigned)).pipe(Effect.orDie);
  const jwt = `${unsigned}.${Base64Url.encode(signature)}`;
  const secretHex = yield* digest.digestHex(Digest.sha256, encoder.encode(jwt));
  return {
    AccessKeyId: parent.accessKeyId,
    SecretAccessKey: secretHex,
    Token: Base64.encode(`jwt/${jwt}`),
    Expiration: DateTime.formatIso(DateTime.makeUnsafe((iat + CREDENTIALS_TTL_SECONDS) * 1000)),
  };
});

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
        const request = yield* HttpServerRequest;
        if (request.method !== "GET") {
          return HttpServerResponse.text("method not allowed", {
            status: 405,
            headers: { allow: "GET" },
          });
        }
        const pathname = new URL(request.url, "http://localhost").pathname;
        if (pathname === "/health") {
          return HttpServerResponse.text("ok");
        }
        if (pathname !== "/") {
          return HttpServerResponse.text("not found", { status: 404 });
        }
        if (Option.isNone(tokenKey)) {
          return HttpServerResponse.text("backups are not configured", { status: 503 });
        }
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
        const credentials = yield* mintPrefixCredentials(s3, prefix, now);
        const payload: SandboxBackupCredentials = {
          ...credentials,
          Bucket: s3.bucketName,
          Endpoint: s3.endpoint,
          Prefix: prefix,
        };
        return yield* HttpServerResponse.json(payload, {
          headers: { "cache-control": "private, no-store" },
        });
      }).pipe(Effect.provide(layerCrypto)),
    };
  }),
);

export default layer;

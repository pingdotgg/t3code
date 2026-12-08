import * as Cloudflare from "@alchemy.run/cloudflare";
import * as Hetzner from "@alchemy.run/hetzner";
import * as Infisical from "@alchemy.run/infisical";
import * as Alchemy from "alchemy";
import * as Output from "alchemy/Output";
import { Random } from "alchemy/Random";
import { retain } from "alchemy/RemovalPolicy";
import * as Secrets from "alchemy/Secrets";
import { sha256 } from "alchemy/Util/sha256";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";

// Upstream's published self-host image, run as upstream documents it. Bump the tag to upgrade.
const EXECUTOR_IMAGE = "ghcr.io/usefulsoftwareco/executor-selfhost:2.0.0-beta.83";
const CLOUDFLARED_IMAGE = "cloudflare/cloudflared:2026.11.0";
const PORT = 4400;
const INFISICAL_PROJECT = "plana-policy-d-yib";
// Writing a secret needs the project's ID, reading accepts its slug.
const INFISICAL_PROJECT_ID = "44700023-a45c-40a7-9f95-2ca69713cce2";
const INFISICAL_PATH = "/executor-server";
const LOCATION = "hel1";
// 2 vCPU, 4 GB.
const SERVER_TYPE = "cx23";
// Encrypts the nightly backups. Its identity is EXECUTOR_BACKUP_AGE_KEY in INFISICAL_PATH, never on the server.
const BACKUP_RECIPIENT = "age1w42ml2lf7zkx5uzsgtedd5vcnd5ddjuzwgfpksrn50qwqlp7rfrqe9e0w5";
const BACKUP_DAYS = 30;

export default Alchemy.Stack(
  "PlanaExecutor",
  {
    // Hetzner's layer also supplies the HTTP client, so it sits under the other two.
    providers: Layer.mergeAll(Cloudflare.providers(), Infisical.providers()).pipe(
      Layer.provideMerge(Hetzner.providers()),
    ),
    state: Cloudflare.state(),
    secrets: [
      // "/" holds the Cloudflare login, INFISICAL_PATH the Hetzner token.
      ...["/", INFISICAL_PATH].map((path) =>
        Infisical.Secrets(({ stage }) => ({
          project: INFISICAL_PROJECT,
          environment: stage === "prod" ? "prod" : "dev",
          path,
        })),
      ),
      Secrets.DotEnv(),
    ],
  },
  Effect.gen(function* () {
    const { stage } = yield* Alchemy.Stack;
    const prod = stage === "prod";
    const name = prod ? "executor" : `executor-${stage}`;
    const hostname = yield* Config.NonEmptyString("EXECUTOR_HOSTNAME").pipe(
      Config.withDefault(`${prod ? "executor-next" : name}.planasolutions.ai`),
    );
    const zoneName = yield* Config.NonEmptyString("EXECUTOR_ZONE_NAME").pipe(
      Config.withDefault("planasolutions.ai"),
    );
    const url = `https://${hostname}`;

    // Executor would make its own keys on the disk. We make them here so Infisical holds a copy
    // that survives the disk, which upstream asks for with supplied keys.
    const authSecret = yield* Random("AuthSecret");
    const encryptionKey = yield* Random("EncryptionKey");
    for (const [id, key, value] of [
      ["AuthSecretCopy", "BETTER_AUTH_SECRET", authSecret.text],
      ["EncryptionKeyCopy", "EXECUTOR_ENCRYPTION_KEY", encryptionKey.text],
    ] as const) {
      yield* Infisical.Secret(id, {
        project: INFISICAL_PROJECT_ID,
        environment: prod ? "prod" : "dev",
        path: INFISICAL_PATH,
        name: key,
        value,
      });
    }

    // SSH is the only open port, for deploys. Alchemy keeps the server's deploy key in its state.
    const firewall = yield* Hetzner.Firewall("ExecutorFirewall", {
      rules: [{ direction: "in", protocol: "tcp", port: "22", sourceIps: ["0.0.0.0/0", "::/0"] }],
    });
    const server = yield* Hetzner.Server("ExecutorServer", {
      name,
      serverType: SERVER_TYPE,
      image: "ubuntu-24.04",
      location: LOCATION,
      firewalls: [firewall],
    });
    // Executor's data, on a disk that outlives the server. Kept if the stack is destroyed.
    const data = yield* Hetzner.Volume("ExecutorData", {
      name: `${name}-data`,
      size: 10,
      format: "ext4",
      location: LOCATION,
    }).pipe(retain());
    const attachment = yield* Hetzner.VolumeAttachment("ExecutorDataAttachment", {
      volume: data,
      server,
      automount: true,
    });
    // Where Hetzner mounts an attached disk.
    const dataDir = Output.interpolate`/mnt/HC_Volume_${attachment.volumeId}`;

    // Public address: a Cloudflare Tunnel. The firewall keeps Executor's own port closed.
    // The address is spelled out because "localhost" can mean ::1, which Executor does not trust.
    const tunnel = yield* Cloudflare.Tunnel.Tunnel("ExecutorTunnel", {
      ingress: [{ hostname, service: `http://127.0.0.1:${PORT}` }, { service: "http_status:404" }],
    });
    const zone = Cloudflare.Zone.Zone.lookup({ name: zoneName });
    yield* Cloudflare.DNS.Record("ExecutorDns", {
      zoneId: zone.zoneId,
      name: hostname,
      type: "CNAME",
      content: Output.interpolate`${tunnel.tunnelId}.cfargotunnel.com`,
      proxied: true,
    });

    // People need a Plana email to reach the hostname. Agents, the CLI, webhooks and OAuth
    // providers reach the paths Executor's own sign-in guards, and the more specific path wins.
    // Upstream routes: apps/hosted/self-host/src/implementation/routes.ts.
    yield* Cloudflare.Access.Application("ExecutorAccess", {
      type: "self_hosted",
      name: `${name} (Plana only)`,
      domain: hostname,
      policies: [{ decision: "allow", include: [{ emailDomain: "planasolutions.ai" }] }],
    });
    yield* Cloudflare.Access.Application("ExecutorAccessOpenPaths", {
      type: "self_hosted",
      name: `${name} (Executor sign-in)`,
      destinations: [
        // MCP and its OAuth discovery. Its consent pages need the dashboard's scripts.
        "/mcp",
        "/mcp/*",
        "/org/*/mcp",
        "/.well-known/*",
        "/assets/*",
        // Executor's API and app sources, each request signed in by Executor.
        "/api",
        "/api/*",
        "/git/*",
        "/oauth/client-metadata.json",
      ].map((path) => ({ type: "public", uri: `${hostname}${path}` })),
      policies: [{ decision: "bypass", include: ["everyone"] }],
    });

    // Both run as containers on the server's own network.
    const executor = yield* Hetzner.Service("ExecutorService", {
      server,
      image: EXECUTOR_IMAGE,
      port: PORT,
      volumes: [{ source: dataDir, destination: "/app/data" }],
      env: {
        BETTER_AUTH_URL: url,
        BETTER_AUTH_SECRET: authSecret.text,
        EXECUTOR_ENCRYPTION_KEY: encryptionKey.text,
        EXECUTOR_APPS_PLATFORM: "true",
        // Only the tunnel connector, on the same server, may speak for visitors' addresses.
        EXECUTOR_TRUSTED_PROXIES: "127.0.0.1",
      },
    });
    yield* Hetzner.Service("ExecutorTunnelService", {
      server,
      image: CLOUDFLARED_IMAGE,
      command: ["tunnel", "--no-autoupdate", "run"],
      env: { TUNNEL_TOKEN: tunnel.token },
    });

    // Nightly encrypted copy of the data disk, off the server. Kept if the stack is destroyed.
    const backups = yield* Cloudflare.R2.Bucket("ExecutorBackups", {
      name: `${name}-backups`,
      jurisdiction: "eu",
      lifecycleRules: [
        {
          id: "expire",
          deleteObjectsTransition: { condition: { type: "Age", maxAge: BACKUP_DAYS * 86400 } },
          abortMultipartUploadsTransition: { condition: { type: "Age", maxAge: 86400 } },
        },
      ],
    }).pipe(retain());
    // Reaches this bucket only. R2 has no write-only grant, but the server can't decrypt what it reads.
    const backupToken = yield* Cloudflare.ApiToken.AccountApiToken("ExecutorBackupToken", {
      name: `${name}-backups-upload`,
      policies: [
        Output.all(backups.accountId, backups.jurisdiction, backups.bucketName).pipe(
          Output.map(([accountId, jurisdiction, bucketName]) => ({
            effect: "allow" as const,
            permissionGroups: ["Workers R2 Storage Bucket Item Write" as const],
            resources: {
              [`com.cloudflare.edge.r2.bucket.${accountId}_${jurisdiction}_${bucketName}`]: "*",
            },
          })),
        ),
      ],
    });
    yield* Hetzner.Service("ExecutorBackup", {
      server,
      schedule: "*-*-* 02:00:00 UTC",
      command: [
        "/bin/bash",
        "-c",
        yield* (yield* FileSystem.FileSystem)
          .readFileString(`${import.meta.dirname}/backup.sh`)
          .pipe(Effect.orDie),
      ],
      env: {
        EXECUTOR_UNIT: executor.unitName,
        DATA_DIR: dataDir,
        HEALTH_URL: `http://127.0.0.1:${PORT}/health`,
        AGE_RECIPIENT: BACKUP_RECIPIENT,
        R2_URL: Output.interpolate`https://${backups.accountId}.${backups.jurisdiction}.r2.cloudflarestorage.com/${backups.bucketName}`,
        // R2's S3 keys for an API token: its ID and the SHA-256 of its value.
        R2_ACCESS_KEY_ID: backupToken.tokenId,
        R2_SECRET_ACCESS_KEY: backupToken.value.pipe(
          Output.mapEffect((value) =>
            sha256(Redacted.value(value)).pipe(Effect.map(Redacted.make)),
          ),
        ),
      },
    });

    return { url, serverAddress: server.ipv4, backupBucket: backups.bucketName };
  }),
);

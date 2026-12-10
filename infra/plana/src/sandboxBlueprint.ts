import type * as Daytona from "@alchemy.run/daytona";
import type { EnvironmentId } from "@t3tools/contracts";
import { SandboxBootPhase } from "@t3tools/contracts/sandbox";
import { CLOUDFLARED_RELEASE_ASSETS } from "@t3tools/shared/cloudflaredRelease";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

const SANDBOX_LOOPBACK_HOST = "127.0.0.1";
const SANDBOX_PORT = 3773;
const SANDBOX_LOCAL_STATE_ROOT = "/var/lib/t3";
const SANDBOX_CLOUDFLARED_PATH = "/usr/local/bin/cloudflared";
// Daytona bills by the region asked for, and `earth` (anywhere) is its cheapest.
const SANDBOX_REGION = "earth";
// Daytona refuses `earth` for an image as too broad, so the image names one region under it.
export const SANDBOX_IMAGE_REGION = "us-east-ash-1";

/** Build args of the Plana sandbox image's Dockerfile (`infra/plana/sandbox-image`). */
export function planaSandboxImageBuildArgs(): Record<string, string> {
  const cloudflared = CLOUDFLARED_RELEASE_ASSETS["linux-x64"]!;
  return {
    CLOUDFLARED_URL: cloudflared.url,
    CLOUDFLARED_SHA256: cloudflared.sha256,
    CLOUDFLARED_PATH: SANDBOX_CLOUDFLARED_PATH,
    T3_STATE_ROOT: SANDBOX_LOCAL_STATE_ROOT,
  };
}

/** `T3CODE_HOME` on the sandbox's persistent disk; `t3 sandbox-boot` backs up its `userdata/` to R2. */
const sandboxHome = (environmentId: EnvironmentId) =>
  `${SANDBOX_LOCAL_STATE_ROOT}/${environmentId}`;

/** `t3 connect --grant`: links the sandbox's running server with a relay-issued grant. */
export function buildT3ConnectGrantArgv(input: {
  readonly environmentId: EnvironmentId;
  readonly linkGrant: string;
}): readonly [string, ...Array<string>] {
  return [
    "t3",
    "connect",
    "--grant",
    input.linkGrant,
    "--json",
    "--base-dir",
    sandboxHome(input.environmentId),
  ];
}

/**
 * Passes once the sandbox's server answers its descriptor with its own environment id, the
 * signal the relay's wake object waits for. The port alone is not enough: the server listens
 * while it migrates its database and answers 503 until it serves.
 */
export function buildServerAnswersProbeArgv(input: {
  readonly environmentId: EnvironmentId;
}): readonly [string, ...Array<string>] {
  return [
    "sh",
    "-c",
    'curl -fsS "$1" | jq -e --arg id "$2" \'.environmentId == $id\' > /dev/null',
    "sh",
    `http://${SANDBOX_LOOPBACK_HOST}:${SANDBOX_PORT}/.well-known/t3/environment`,
    input.environmentId,
  ];
}

/**
 * What `getOrCreate` creates an account's sandbox from. It is part of the create's idempotency
 * key, so every caller for one account must build the same input: nothing per request belongs
 * in it. `extraEnv` joins the env; the keys set here win over it.
 */
export function planaSandboxInput(input: {
  readonly environmentId: EnvironmentId;
  /** The relay account id of the sandbox's user. Only this account's connects wake it. */
  readonly ownerUserId: string;
  readonly orgId: string;
  readonly relayUrl: string;
  /** Where `t3 sandbox-boot` gets the R2 credentials, bucket and prefix of this account's backups. */
  readonly backup?: { readonly credentialsUrl: string; readonly token: string };
  readonly extraEnv?: Readonly<Record<string, string>>;
}): Omit<Daytona.CreateSandboxInput, "name" | "wait" | "idempotencyKey"> {
  return {
    regionId: SANDBOX_REGION,
    persistent: true,
    lifecyclePolicy: {
      idleExpiry: "15 minutes",
      onIdleTimeout: "pause",
      timeout: "24 hours",
      onTimeout: "pause",
      wakeOnRequest: false,
    },
    env: {
      ...input.extraEnv,
      T3CODE_HOST: SANDBOX_LOOPBACK_HOST,
      T3CODE_PORT: String(SANDBOX_PORT),
      T3CODE_HOME: sandboxHome(input.environmentId),
      T3CODE_NO_BROWSER: "true",
      T3CODE_RELAY_URL: input.relayUrl,
      T3CODE_CLOUDFLARED_PATH: SANDBOX_CLOUDFLARED_PATH,
      T3CODE_ENVIRONMENT_ID: input.environmentId,
      ...(input.backup === undefined
        ? {}
        : {
            PLANA_BACKUP_CREDENTIALS_URL: input.backup.credentialsUrl,
            PLANA_BACKUP_TOKEN: input.backup.token,
          }),
    },
    labels: {
      "plana.org_id": input.orgId,
      "t3.environment_id": input.environmentId,
      "t3.user_id": input.ownerUserId,
    },
  };
}

const decodeSandboxBootPhaseOption = Schema.decodeUnknownOption(
  Schema.fromJsonString(SandboxBootPhase),
);

export function decodeSandboxBootPhase(raw: string): SandboxBootPhase | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  const decoded = decodeSandboxBootPhaseOption(trimmed);
  return Option.isSome(decoded) ? decoded.value : null;
}

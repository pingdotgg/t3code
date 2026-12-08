import type * as DaytonaV2 from "@alchemy.run/daytona/v2";
import type { EnvironmentId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";

export const SANDBOX_LOOPBACK_HOST = "127.0.0.1";
export const SANDBOX_DEFAULT_PORT = 3773;
export const SANDBOX_LOCAL_STATE_ROOT = "/var/lib/t3";
export const SANDBOX_CLOUDFLARED_PATH = "/usr/local/bin/cloudflared";
export const SANDBOX_REGION = "us-east-ash-1";
/**
 * The relay account that may wake the sandbox. An environment id is self-asserted when an
 * account links an environment, so the id alone does not prove who owns the sandbox.
 */
export const SANDBOX_OWNER_LABEL = "t3.user_id";
export const SANDBOX_ENVIRONMENT_LABEL = "t3.environment_id";

export interface SandboxContainerEnvInput {
  readonly environmentId: EnvironmentId;
  readonly orgId: string;
  readonly relayUrl: string;
  readonly port?: number;
  readonly localStateRoot?: string;
  readonly cloudflaredPath?: string;
  readonly extraEnv?: Readonly<Record<string, string>>;
}

export interface PlanaSandboxInput extends SandboxContainerEnvInput {
  /** The relay account id of the sandbox's user. Only this account's connects wake it. */
  readonly ownerUserId: string;
}

/**
 * Derives the per-sandbox state directory on local persistent sandbox disk
 * (`<baseDir>/userdata/statev2.sqlite`).
 * Litestream -> R2 replication is tracked separately in Plana-Solutions/t3-plana#2.
 */
export function sandboxStateBaseDir(
  environmentId: EnvironmentId,
  localStateRoot = SANDBOX_LOCAL_STATE_ROOT,
): string {
  const normalizedRoot = localStateRoot.replace(/\/+$/u, "");
  return `${normalizedRoot}/${environmentId}`;
}

/**
 * Container environment for a Plana sandbox.
 * `t3` generates its own environment signing key inside the sandbox and asks to join the
 * account with `t3 connect --for`, so no tunnel, relay or account credentials are pre-seeded.
 */
export function buildSandboxContainerEnv(
  input: SandboxContainerEnvInput,
): Readonly<Record<string, string>> {
  const localStateRoot = input.localStateRoot ?? SANDBOX_LOCAL_STATE_ROOT;
  const port = input.port ?? SANDBOX_DEFAULT_PORT;
  return {
    ...input.extraEnv,
    T3CODE_HOST: SANDBOX_LOOPBACK_HOST,
    T3CODE_PORT: String(port),
    T3CODE_HOME: sandboxStateBaseDir(input.environmentId, localStateRoot),
    T3CODE_NO_BROWSER: "true",
    T3CODE_RELAY_URL: input.relayUrl,
    T3CODE_CLOUDFLARED_PATH: input.cloudflaredPath ?? SANDBOX_CLOUDFLARED_PATH,
    T3CODE_ENVIRONMENT_ID: input.environmentId,
    PLANA_ORG_ID: input.orgId,
  };
}

/** `t3 connect --for`: asks to add this sandbox to the account with `email`. */
export function buildT3ConnectRequestArgv(input: {
  readonly environmentId: EnvironmentId;
  readonly email: string;
  readonly localStateRoot?: string;
}): readonly [string, ...Array<string>] {
  return [
    "t3",
    "connect",
    "--for",
    input.email,
    "--json",
    "--base-dir",
    sandboxStateBaseDir(input.environmentId, input.localStateRoot),
  ];
}

export function buildT3ConnectRequestStatusArgv(input: {
  readonly environmentId: EnvironmentId;
  readonly localStateRoot?: string;
}): readonly [string, ...Array<string>] {
  return [
    "t3",
    "connect",
    "request",
    "status",
    "--json",
    "--base-dir",
    sandboxStateBaseDir(input.environmentId, input.localStateRoot),
  ];
}

/**
 * Passes once the sandbox's server answers its descriptor with its own environment id, the
 * signal the relay's wake object waits for. The port alone is not enough: the server listens
 * while it migrates its database and answers 503 until it serves.
 */
export function buildServerAnswersProbeArgv(input: {
  readonly environmentId: EnvironmentId;
  readonly port?: number;
}): readonly [string, ...Array<string>] {
  const port = input.port ?? SANDBOX_DEFAULT_PORT;
  return [
    "sh",
    "-c",
    'curl -fsS "$1" | jq -e --arg id "$2" \'.environmentId == $id\' > /dev/null',
    "sh",
    `http://${SANDBOX_LOOPBACK_HOST}:${port}/.well-known/t3/environment`,
    input.environmentId,
  ];
}

/** What `t3 connect --for --json` and `t3 connect request status --json` print. */
const ConnectRequestOutput = Schema.Union([
  Schema.Struct({ status: Schema.Literal("already_linked") }),
  Schema.Struct({
    requestId: Schema.String,
    status: Schema.Literals([
      "pending",
      "approved",
      "linked",
      "rejected",
      "cancelled",
      "expired",
      "failed",
    ]),
    code: Schema.String,
  }),
]);
export const decodeConnectRequestOutput = Schema.decodeUnknownOption(
  Schema.fromJsonString(ConnectRequestOutput),
);

/**
 * What `getOrCreate` creates an account's sandbox from, under the name `environmentId`. Every
 * caller for one account must build the same input, since it is part of the create's
 * idempotency key: nothing per request belongs in it.
 */
export function planaSandboxInput(
  input: PlanaSandboxInput,
): Omit<DaytonaV2.CreateSandboxInput, "name" | "wait" | "idempotencyKey"> {
  return {
    regionId: SANDBOX_REGION,
    persistent: true,
    lifecyclePolicy: {
      idleExpiry: "5 minutes",
      onIdleTimeout: "pause",
      timeout: "24 hours",
      onTimeout: "pause",
      wakeOnRequest: false,
    },
    env: { ...buildSandboxContainerEnv(input) },
    labels: {
      "plana.org_id": input.orgId,
      [SANDBOX_ENVIRONMENT_LABEL]: input.environmentId,
      [SANDBOX_OWNER_LABEL]: input.ownerUserId,
    },
  };
}

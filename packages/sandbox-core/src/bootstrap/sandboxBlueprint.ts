import type { EnvironmentId } from "@t3tools/contracts";
import type { SandboxCreateRequest, SandboxStorageMount } from "@t3tools/contracts/sandbox";
import type * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";

import {
  DAYTONA_V2_DEFAULT_IDLE_TIMEOUT_SECONDS,
  DAYTONA_V2_DEFAULT_REGION,
  DAYTONA_V2_OWNER_LABEL,
  DAYTONA_V2_PROVIDER_KIND,
} from "../daytona/DaytonaV2SandboxProvider.ts";

export const SANDBOX_LOOPBACK_HOST = "127.0.0.1";
export const SANDBOX_DEFAULT_PORT = 3773;
export const SANDBOX_LOCAL_STATE_ROOT = "/var/lib/t3";
export const SANDBOX_CLOUDFLARED_PATH = "/usr/local/bin/cloudflared";
export const PLANA_SHARED_MOUNT_PATH = "/mnt/plana";
export const ARCHIL_DEFAULT_REGION = "aws-us-east-1";
export const ARCHIL_DEFAULT_MOUNT_MODE = "conditional" as const;

export type ArchilMountMode = "exclusive" | "conditional" | "shared" | "read-only";

export interface ArchilDiskMountConfig {
  readonly diskId: string;
  readonly mountToken: Redacted.Redacted<string>;
  readonly region?: string;
  readonly mode?: ArchilMountMode;
  readonly subdirectory?: string;
  readonly mountPath?: string;
}

export interface SandboxContainerEnvInput {
  readonly environmentId: EnvironmentId;
  readonly orgId: string;
  readonly relayUrl: string;
  readonly port?: number;
  readonly localStateRoot?: string;
  readonly sharedMountPath?: string;
  readonly cloudflaredPath?: string;
  readonly extraEnv?: Readonly<Record<string, string>>;
}

export interface PlanaDaytonaSandboxRequestInput extends SandboxContainerEnvInput {
  /** Org-scoped Daytona v2 Project or pool identifier. */
  readonly providerInstanceId: string;
  /** The relay account id of the sandbox's user. Only this account's connects wake it. */
  readonly ownerUserId: string;
  readonly image?: string;
  readonly region?: string;
  readonly idleTimeoutSeconds?: number;
  readonly labels?: Readonly<Record<string, string>>;
}

/**
 * Derives the per-sandbox state directory on local persistent sandbox disk
 * (`<baseDir>/userdata/statev2.sqlite`), never on `/mnt/plana` (Archil FUSE).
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
  const sharedMountPath = input.sharedMountPath ?? PLANA_SHARED_MOUNT_PATH;
  const port = input.port ?? SANDBOX_DEFAULT_PORT;
  return {
    ...input.extraEnv,
    T3CODE_HOST: SANDBOX_LOOPBACK_HOST,
    T3CODE_PORT: String(port),
    T3CODE_HOME: sandboxStateBaseDir(input.environmentId, localStateRoot),
    T3CODE_NO_BROWSER: "true",
    T3CODE_RELAY_URL: input.relayUrl,
    T3CODE_CLOUDFLARED_PATH: input.cloudflaredPath ?? SANDBOX_CLOUDFLARED_PATH,
    PLANA_MOUNT_PATH: sharedMountPath,
    PLANA_ENVIRONMENT_ID: input.environmentId,
    PLANA_ORG_ID: input.orgId,
  };
}

/**
 * Builds the `archil mount` argv matching `@alchemy.run/archil`'s `MountDisk` CLI contract.
 */
export function buildArchilMountArgv(
  input: ArchilDiskMountConfig,
): readonly [string, ...Array<string>] {
  const mountPath = input.mountPath ?? PLANA_SHARED_MOUNT_PATH;
  const region = input.region ?? ARCHIL_DEFAULT_REGION;
  const mode = input.mode ?? ARCHIL_DEFAULT_MOUNT_MODE;
  const target = input.subdirectory
    ? `${input.diskId}:/${input.subdirectory.replace(/^\/+/u, "")}`
    : input.diskId;
  const modeFlag =
    mode === "shared"
      ? ["--shared"]
      : mode === "conditional"
        ? ["--conditional"]
        : mode === "read-only"
          ? ["--read-only"]
          : [];
  return ["archil", "mount", target, mountPath, "--region", region, ...modeFlag];
}

export function buildT3ServerArgv(input: {
  readonly environmentId: EnvironmentId;
  readonly port?: number;
  readonly localStateRoot?: string;
}): readonly [string, ...Array<string>] {
  return [
    "t3",
    "--host",
    SANDBOX_LOOPBACK_HOST,
    "--port",
    String(input.port ?? SANDBOX_DEFAULT_PORT),
    "--base-dir",
    sandboxStateBaseDir(input.environmentId, input.localStateRoot),
    "--no-browser",
  ];
}

const shellQuote = (value: string): string => `'${value.replaceAll("'", `'\\''`)}'`;

/**
 * Exits 0 while a server runs on this state dir. Reads the pid the server records itself
 * (`apps/server/src/serverRuntimeState.ts`); the command line is checked so a pid reused after a
 * restart is not taken for the server.
 */
export function buildT3ServerCheckArgv(input: {
  readonly environmentId: EnvironmentId;
  readonly localStateRoot?: string;
}): readonly [string, ...Array<string>] {
  const statePath = `${sandboxStateBaseDir(input.environmentId, input.localStateRoot)}/userdata/server-runtime.json`;
  return [
    "bash",
    "-c",
    `pid=$(grep -o '"pid":[0-9]*' ${shellQuote(statePath)} 2>/dev/null | cut -d: -f2) && [ -n "$pid" ] && grep -qa -- --base-dir "/proc/$pid/cmdline"`,
  ];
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

export function buildPlanaDaytonaCreateRequest(
  input: PlanaDaytonaSandboxRequestInput,
): SandboxCreateRequest {
  const sharedMountPath = input.sharedMountPath ?? PLANA_SHARED_MOUNT_PATH;
  const storageMounts: ReadonlyArray<SandboxStorageMount> = [{ mountPath: sharedMountPath }];
  return {
    environmentId: input.environmentId,
    providerKind: DAYTONA_V2_PROVIDER_KIND,
    providerInstanceId: input.providerInstanceId,
    region: input.region ?? DAYTONA_V2_DEFAULT_REGION,
    ...(input.image === undefined ? {} : { image: input.image }),
    persistent: true,
    idleTimeoutSeconds: input.idleTimeoutSeconds ?? DAYTONA_V2_DEFAULT_IDLE_TIMEOUT_SECONDS,
    storageMounts,
    env: buildSandboxContainerEnv(input),
    labels: {
      ...input.labels,
      "plana.org_id": input.orgId,
      "t3.environment_id": input.environmentId,
      [DAYTONA_V2_OWNER_LABEL]: input.ownerUserId,
    },
  };
}

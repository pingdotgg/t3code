// @effect-diagnostics anyUnknownInErrorContext:off layerMergeAllWithDependencies:off - Alchemy provider helpers expose framework-owned requirements.
import * as Archil from "@alchemy.run/archil";
import * as Cloudflare from "@alchemy.run/cloudflare";
import * as DaytonaV2 from "@alchemy.run/daytona-v2";
import type * as Dockerfile from "@alchemy.run/docker/Dockerfile";
import { CLOUDFLARED_RELEASE_ASSETS, CLOUDFLARED_VERSION } from "@t3tools/shared/relayClient";
import * as Alchemy from "alchemy";
import * as Output from "alchemy/Output";
import { sha256 } from "alchemy/Util/sha256";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";

import {
  DAYTONA_V2_DEFAULT_IDLE_TIMEOUT_SECONDS,
  DAYTONA_V2_DEFAULT_MAX_SESSION_TIMEOUT_SECONDS,
  DAYTONA_V2_DEFAULT_REGION,
  DAYTONA_V2_PROVIDER_KIND,
} from "../daytona/DaytonaV2SandboxProvider.ts";
import {
  ARCHIL_DEFAULT_MOUNT_MODE,
  ARCHIL_DEFAULT_REGION,
  PLANA_SHARED_MOUNT_PATH,
  SANDBOX_CLOUDFLARED_PATH,
  SANDBOX_DEFAULT_PORT,
  SANDBOX_LOCAL_STATE_ROOT,
  SANDBOX_LOOPBACK_HOST,
  type ArchilMountMode,
} from "../bootstrap/sandboxBlueprint.ts";

export const DAYTONA_ORG_RUNTIME_KEY_PERMISSIONS = [
  "read:sandboxes",
  "write:sandboxes",
  "delete:sandboxes",
] as const;

export const SANDBOX_CLOUDFLARED_VERSION = CLOUDFLARED_VERSION;

export interface PlanaSandboxImageInput {
  readonly name?: string;
  readonly stage: string;
  readonly region?: string;
  /** A pinned Plana `t3` build, as an npm spec or tarball URL. */
  readonly t3CodePackage: string;
  readonly cpuArch?: "amd64" | "arm64";
}

export function planaSandboxImageName(stage: string): string {
  const safeStage = sanitizeIdentifierSegment(stage) || "dev";
  return `plana-t3-sandbox-${safeStage}`;
}

/**
 * Builds the inline Dockerfile for Plana Daytona v2 sandboxes:
 * `cloudflared` (exact upstream version + SHA-256), `fuse3` + `archil` CLI, and `t3`.
 * Zero `COPY` files and zero `EXPOSE` directives.
 */
export function buildPlanaSandboxDockerfile(input: {
  readonly cpuArch?: "amd64" | "arm64";
  /** A pinned Plana `t3` build, as an npm spec or tarball URL. */
  readonly t3CodePackage: string;
}): Dockerfile.InlineDockerfile {
  const arch = input.cpuArch ?? "amd64";
  const assetKey = arch === "arm64" ? "linux-arm64" : "linux-x64";
  const asset = CLOUDFLARED_RELEASE_ASSETS[assetKey]!;
  return {
    content: [
      "FROM node:22-bookworm-slim",
      ...Archil.archilClientCapability.install,
      "RUN apt-get update \\",
      "  && apt-get install -y --no-install-recommends git tini \\",
      "  && rm -rf /var/lib/apt/lists/* \\",
      `  && curl -fsSL "${asset.url}" -o "${SANDBOX_CLOUDFLARED_PATH}" \\`,
      `  && echo "${asset.sha256}  ${SANDBOX_CLOUDFLARED_PATH}" | sha256sum -c - \\`,
      `  && chmod +x "${SANDBOX_CLOUDFLARED_PATH}" \\`,
      `  && npm install -g "${input.t3CodePackage}" \\`,
      `  && mkdir -p "${SANDBOX_LOCAL_STATE_ROOT}" "${PLANA_SHARED_MOUNT_PATH}"`,
      `ENV T3CODE_HOST=${SANDBOX_LOOPBACK_HOST} \\`,
      `    T3CODE_PORT=${String(SANDBOX_DEFAULT_PORT)} \\`,
      "    T3CODE_NO_BROWSER=true \\",
      `    T3CODE_CLOUDFLARED_PATH=${SANDBOX_CLOUDFLARED_PATH} \\`,
      `    PLANA_MOUNT_PATH=${PLANA_SHARED_MOUNT_PATH}`,
    ].join("\n"),
  };
}

/**
 * Declares the Plana sandbox image as a native Daytona v2 Alchemy resource
 * built remotely on Daytona's builders from `Dockerfile.inline`.
 */
export const provisionPlanaSandboxImage = Effect.fn(
  "DaytonaOrgScaffold.provisionPlanaSandboxImage",
)(function* (input: PlanaSandboxImageInput) {
  return yield* DaytonaV2.Image("PlanaSandboxImage", {
    name: input.name ?? planaSandboxImageName(input.stage),
    dockerfile: buildPlanaSandboxDockerfile({
      ...(input.cpuArch === undefined ? {} : { cpuArch: input.cpuArch }),
      t3CodePackage: input.t3CodePackage,
    }),
    regionId: input.region ?? DAYTONA_V2_DEFAULT_REGION,
    ...(input.cpuArch === undefined ? {} : { cpuArch: input.cpuArch }),
  });
});

/**
 * Builds an executable Alchemy Stack that builds and publishes the Plana sandbox
 * `DaytonaV2.Image` into a project using project-scoped Daytona v2 credentials.
 */
export function makePlanaSandboxImageStack(input: PlanaSandboxImageInput) {
  const imageName = input.name ?? planaSandboxImageName(input.stage);
  return Alchemy.Stack(
    `PlanaImage-${imageName}`,
    {
      providers: DaytonaV2.providers(),
      state: Cloudflare.state(),
    },
    Effect.gen(function* () {
      const image = yield* provisionPlanaSandboxImage(input);
      return {
        imageId: image.imageId,
        imageName: image.name,
        status: image.status,
        regionId: image.regionId,
        buildHash: image.buildHash,
      };
    }),
  );
}

export interface DaytonaOrgTenantInput {
  readonly orgId: string;
  readonly orgSlug: string;
  readonly stage: string;
  readonly region?: string;
  readonly idleTimeoutSeconds?: number;
  readonly sharedMountPath?: string;
  readonly archilRegion?: string;
  readonly archilMountMode?: ArchilMountMode;
  readonly monthlyBudgetCents?: number | null;
  readonly dataPolicy?: DaytonaV2.ProjectProps["dataPolicy"];
}

export interface DaytonaOrgProvisioningPlan {
  readonly orgId: string;
  readonly providerKind: typeof DAYTONA_V2_PROVIDER_KIND;
  /** Used as `SandboxProviderRef.providerInstanceId` to scope org credentials. */
  readonly providerInstanceId: string;
  readonly daytonaProject: {
    readonly name: string;
    readonly region: string;
    readonly apiKeyName: string;
    readonly permissions: ReadonlyArray<string>;
  };
  readonly sharedStorage: {
    readonly r2BucketName: string;
    readonly archilDiskName: string;
    readonly archilRegion: string;
    readonly archilMountMode: ArchilMountMode;
    readonly mountPath: string;
    readonly storageDriver: "archil_byob_r2";
  };
  readonly defaultSandboxPolicy: {
    readonly ports: ReadonlyArray<never>;
    readonly public: false;
    readonly persistent: true;
    readonly onIdleTimeout: "pause";
    readonly idleTimeoutSeconds: number;
    readonly maxSessionTimeoutSeconds: number;
    readonly retainIdleTunnel: true;
  };
}

function sanitizeIdentifierSegment(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/gu, "-")
    .replace(/^-+|-+$/gu, "")
    .slice(0, 32);
}

export function daytonaOrgProjectName(orgSlug: string, stage: string): string {
  const safeSlug = sanitizeIdentifierSegment(orgSlug) || "org";
  const safeStage = sanitizeIdentifierSegment(stage) || "dev";
  return `plana-${safeStage}-${safeSlug}`;
}

export function planaOrgR2BucketName(orgSlug: string, stage: string): string {
  const safeSlug = sanitizeIdentifierSegment(orgSlug) || "org";
  const safeStage = sanitizeIdentifierSegment(stage) || "dev";
  return `plana-${safeStage}-${safeSlug}-storage`;
}

export function planaOrgArchilDiskName(orgSlug: string, stage: string): string {
  const safeSlug = sanitizeIdentifierSegment(orgSlug) || "org";
  const safeStage = sanitizeIdentifierSegment(stage) || "dev";
  return `plana-${safeStage}-${safeSlug}-disk`;
}

export function buildDaytonaOrgProvisioningPlan(
  input: DaytonaOrgTenantInput,
): DaytonaOrgProvisioningPlan {
  const projectName = daytonaOrgProjectName(input.orgSlug, input.stage);
  const region = input.region ?? DAYTONA_V2_DEFAULT_REGION;
  return {
    orgId: input.orgId,
    providerKind: DAYTONA_V2_PROVIDER_KIND,
    providerInstanceId: projectName,
    daytonaProject: {
      name: projectName,
      region,
      apiKeyName: `${projectName}-runtime`,
      permissions: [...DAYTONA_ORG_RUNTIME_KEY_PERMISSIONS],
    },
    sharedStorage: {
      r2BucketName: planaOrgR2BucketName(input.orgSlug, input.stage),
      archilDiskName: planaOrgArchilDiskName(input.orgSlug, input.stage),
      archilRegion: input.archilRegion ?? ARCHIL_DEFAULT_REGION,
      archilMountMode: input.archilMountMode ?? ARCHIL_DEFAULT_MOUNT_MODE,
      mountPath: input.sharedMountPath ?? PLANA_SHARED_MOUNT_PATH,
      storageDriver: "archil_byob_r2",
    },
    defaultSandboxPolicy: {
      ports: [],
      public: false,
      persistent: true,
      onIdleTimeout: "pause",
      idleTimeoutSeconds: input.idleTimeoutSeconds ?? DAYTONA_V2_DEFAULT_IDLE_TIMEOUT_SECONDS,
      maxSessionTimeoutSeconds: DAYTONA_V2_DEFAULT_MAX_SESSION_TIMEOUT_SECONDS,
      retainIdleTunnel: true,
    },
  };
}

/**
 * Provisions a B2B org's isolated Daytona v2 Project + least-privilege ProjectApiKey,
 * Cloudflare R2 bucket + bucket-scoped API token, and BYOB R2-backed Archil.Disk + DiskUser
 * as native Alchemy resources.
 */
export const provisionDaytonaOrgTenant = Effect.fn("DaytonaOrgScaffold.provisionDaytonaOrgTenant")(
  function* (input: DaytonaOrgTenantInput) {
    const plan = buildDaytonaOrgProvisioningPlan(input);
    const { accountId } = yield* yield* Cloudflare.CloudflareEnvironment;

    const project = yield* DaytonaV2.Project("DaytonaOrgProject", {
      name: plan.daytonaProject.name,
      lifecyclePolicy: {
        persistent: {
          idleTimeout: `${plan.defaultSandboxPolicy.idleTimeoutSeconds} seconds`,
          onIdleTimeout: "pause",
          timeout: `${plan.defaultSandboxPolicy.maxSessionTimeoutSeconds} seconds`,
          onTimeout: "pause",
          wakeOnRequest: false,
        },
      },
      ...(input.monthlyBudgetCents === undefined
        ? {}
        : { monthlyBudgetCents: input.monthlyBudgetCents }),
      ...(input.dataPolicy === undefined ? {} : { dataPolicy: input.dataPolicy }),
    });
    const apiKey = yield* DaytonaV2.ProjectApiKey("DaytonaOrgRuntimeKey", {
      project,
      name: plan.daytonaProject.apiKeyName,
      permissions: [...plan.daytonaProject.permissions],
      syncToV0: false,
    });

    const storageBucket = yield* Cloudflare.R2.Bucket("OrgSharedStorageBucket", {
      name: plan.sharedStorage.r2BucketName,
      forceDestroy: input.stage !== "prod",
    });
    const r2ArchilToken = yield* Cloudflare.ApiToken.AccountApiToken("OrgArchilR2Token", {
      name: `${plan.sharedStorage.r2BucketName}-archil`,
      accountId,
      policies: [
        {
          effect: "allow",
          permissionGroups: [
            "Workers R2 Storage Bucket Item Read",
            "Workers R2 Storage Bucket Item Write",
          ],
          resources: Output.all(storageBucket.bucketName, storageBucket.jurisdiction).pipe(
            Output.map(([bucketName, jurisdiction]) => ({
              [`com.cloudflare.edge.r2.bucket.${accountId}_${jurisdiction}_${bucketName}`]: "*",
            })),
          ),
        },
      ],
    });
    const r2Endpoint = storageBucket.jurisdiction.pipe(
      Output.map((jurisdiction) =>
        jurisdiction === "default"
          ? `https://${accountId}.r2.cloudflarestorage.com`
          : `https://${accountId}.${jurisdiction}.r2.cloudflarestorage.com`,
      ),
    );
    const r2SecretAccessKey = r2ArchilToken.value.pipe(
      Output.mapEffect((value) => sha256(Redacted.value(value)).pipe(Effect.map(Redacted.make))),
    );
    const archilDisk = yield* Archil.Disk("OrgSharedDisk", {
      name: plan.sharedStorage.archilDiskName,
      storage: {
        type: "r2",
        bucketName: storageBucket.bucketName,
        bucketEndpoint: r2Endpoint,
        accessKeyId: r2ArchilToken.tokenId.pipe(Output.map(Redacted.make)),
        secretAccessKey: r2SecretAccessKey,
      },
    });
    const archilMountUser = yield* Archil.DiskUser("OrgSandboxMountUser", {
      disk: archilDisk.diskId,
      nickname: `${plan.sharedStorage.archilDiskName}-sandbox`,
      type: "token",
    });

    return {
      plan,
      project,
      apiKey,
      storageBucket,
      r2ArchilToken,
      archilDisk,
      archilMountUser,
    };
  },
);

/**
 * Builds an executable Alchemy Stack for onboarding a B2B org tenant with
 * `@alchemy.run/daytona-v2`, `@alchemy.run/cloudflare`, and `@alchemy.run/archil`.
 */
export function makePlanaDaytonaOrgStack(input: DaytonaOrgTenantInput) {
  const plan = buildDaytonaOrgProvisioningPlan(input);
  return Alchemy.Stack(
    `PlanaOrg-${plan.providerInstanceId}`,
    {
      providers: Layer.mergeAll(Archil.providers(), Cloudflare.providers(), DaytonaV2.providers()),
      state: Cloudflare.state(),
    },
    Effect.gen(function* () {
      const tenant = yield* provisionDaytonaOrgTenant(input);
      return {
        orgId: tenant.plan.orgId,
        providerInstanceId: tenant.plan.providerInstanceId,
        projectId: tenant.project.projectId,
        projectName: tenant.project.name,
        apiKeyId: tenant.apiKey.keyId,
        apiKeyToken: tenant.apiKey.token,
        apiBaseUrl: tenant.apiKey.apiBaseUrl,
        r2BucketName: tenant.storageBucket.bucketName,
        archilDiskId: tenant.archilDisk.diskId,
        archilDiskName: tenant.archilDisk.name,
        archilRegion: tenant.archilDisk.region,
        archilMountToken: tenant.archilMountUser.token,
        mountPath: tenant.plan.sharedStorage.mountPath,
      };
    }),
  );
}

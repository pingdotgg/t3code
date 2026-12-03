import * as Archil from "@alchemy.run/archil";
import { CLOUDFLARED_RELEASE_ASSETS } from "@t3tools/shared/relayClient";
import { describe, expect, it } from "@effect/vitest";

import {
  buildDaytonaOrgProvisioningPlan,
  buildPlanaSandboxDockerfile,
  planaSandboxImageName,
} from "./daytonaOrgScaffold.ts";

describe("daytonaOrgScaffold", () => {
  it("builds an inline Dockerfile with pinned cloudflared, Archil capability install, and zero COPY/EXPOSE", () => {
    const amd64 = buildPlanaSandboxDockerfile({ t3CodePackage: "@plana-solutions/t3@1.2.3" });
    const content = amd64.content;
    if (typeof content !== "string") {
      throw new Error("Expected string inline Dockerfile content");
    }

    const amd64Asset = CLOUDFLARED_RELEASE_ASSETS["linux-x64"]!;
    expect(content).toContain("FROM node:22-bookworm-slim");
    for (const line of Archil.archilClientCapability.install) {
      expect(content).toContain(line);
    }
    expect(content).toContain(amd64Asset.url);
    expect(content).toContain(amd64Asset.sha256);
    expect(content).toContain('npm install -g "@plana-solutions/t3@1.2.3"');
    expect(content).toContain("T3CODE_HOST=127.0.0.1");
    expect(content).not.toMatch(/^\s*COPY\b/mu);
    expect(content).not.toMatch(/^\s*EXPOSE\b/mu);

    const arm64 = buildPlanaSandboxDockerfile({
      cpuArch: "arm64",
      t3CodePackage: "https://example.com/plana-t3-1.2.3.tgz",
    });
    if (typeof arm64.content !== "string") {
      throw new Error("Expected string inline Dockerfile content");
    }
    const arm64Asset = CLOUDFLARED_RELEASE_ASSETS["linux-arm64"]!;
    expect(arm64.content).toContain(arm64Asset.url);
    expect(arm64.content).toContain(arm64Asset.sha256);
    expect(arm64.content).toContain('npm install -g "https://example.com/plana-t3-1.2.3.tgz"');
  });

  it("builds a sanitized org provisioning plan with zero-port pause policy and BYOB R2 Archil storage", () => {
    const plan = buildDaytonaOrgProvisioningPlan({
      orgId: "org_acme_123",
      orgSlug: "Acme Corp!!",
      stage: "Prod",
    });

    expect(plan).toMatchObject({
      orgId: "org_acme_123",
      providerKind: "daytona_v2",
      providerInstanceId: "plana-prod-acme-corp",
      daytonaProject: {
        name: "plana-prod-acme-corp",
        region: "us-east-ash-1",
        apiKeyName: "plana-prod-acme-corp-runtime",
      },
      sharedStorage: {
        r2BucketName: "plana-prod-acme-corp-storage",
        archilDiskName: "plana-prod-acme-corp-disk",
        archilRegion: "aws-us-east-1",
        archilMountMode: "conditional",
        mountPath: "/mnt/plana",
        storageDriver: "archil_byob_r2",
      },
      defaultSandboxPolicy: {
        ports: [],
        public: false,
        persistent: true,
        onIdleTimeout: "pause",
        idleTimeoutSeconds: 300,
        maxSessionTimeoutSeconds: 86_400,
        retainIdleTunnel: true,
      },
    });
    expect(planaSandboxImageName("Prod_US")).toBe("plana-t3-sandbox-prod-us");
  });
});

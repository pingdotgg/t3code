import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Redacted from "effect/Redacted";

import {
  ARCHIL_DEFAULT_MOUNT_MODE,
  ARCHIL_DEFAULT_REGION,
  PLANA_SHARED_MOUNT_PATH,
  SANDBOX_CLOUDFLARED_PATH,
  SANDBOX_DEFAULT_PORT,
  SANDBOX_LOCAL_STATE_ROOT,
  SANDBOX_LOOPBACK_HOST,
  buildArchilMountArgv,
  buildPlanaDaytonaCreateRequest,
  buildSandboxContainerEnv,
  buildT3ConnectRequestArgv,
  buildT3ServerArgv,
  buildT3ServerCheckArgv,
  decodeConnectRequestOutput,
  sandboxStateBaseDir,
} from "./sandboxBlueprint.ts";
import {
  DAYTONA_ORG_RUNTIME_KEY_PERMISSIONS,
  SANDBOX_CLOUDFLARED_VERSION,
  buildDaytonaOrgProvisioningPlan,
  buildPlanaSandboxDockerfile,
  makePlanaDaytonaOrgStack,
  makePlanaSandboxImageStack,
} from "../provisioning/daytonaOrgScaffold.ts";

describe("sandbox blueprint and org provisioning scaffold", () => {
  it("builds container env, Archil/t3 argv, and the t3 connect --for request", () => {
    const environmentId = EnvironmentId.make("env-user-sandbox-1");
    const expectedHome = sandboxStateBaseDir(environmentId, SANDBOX_LOCAL_STATE_ROOT);
    expect(expectedHome).toBe("/var/lib/t3/env-user-sandbox-1");
    expect(expectedHome.startsWith(PLANA_SHARED_MOUNT_PATH)).toBe(false);

    const env = buildSandboxContainerEnv({
      environmentId,
      orgId: "org_123",
      relayUrl: "https://relay.planasolutions.ai",
    });
    expect(env).toEqual({
      T3CODE_HOST: SANDBOX_LOOPBACK_HOST,
      T3CODE_PORT: String(SANDBOX_DEFAULT_PORT),
      T3CODE_HOME: expectedHome,
      T3CODE_NO_BROWSER: "true",
      T3CODE_RELAY_URL: "https://relay.planasolutions.ai",
      T3CODE_CLOUDFLARED_PATH: SANDBOX_CLOUDFLARED_PATH,
      PLANA_MOUNT_PATH: "/mnt/plana",
      PLANA_ENVIRONMENT_ID: "env-user-sandbox-1",
      PLANA_ORG_ID: "org_123",
    });

    expect(
      buildArchilMountArgv({
        diskId: "dsk-org-acme",
        mountToken: Redacted.make("archil_tok_123"),
      }),
    ).toEqual([
      "archil",
      "mount",
      "dsk-org-acme",
      "/mnt/plana",
      "--region",
      ARCHIL_DEFAULT_REGION,
      "--conditional",
    ]);

    expect(buildT3ConnectRequestArgv({ environmentId, email: "owner@example.com" })).toEqual([
      "t3",
      "connect",
      "--for",
      "owner@example.com",
      "--json",
      "--base-dir",
      "/var/lib/t3/env-user-sandbox-1",
    ]);

    expect(buildT3ServerArgv({ environmentId })).toEqual([
      "t3",
      "--host",
      "127.0.0.1",
      "--port",
      "3773",
      "--base-dir",
      "/var/lib/t3/env-user-sandbox-1",
      "--no-browser",
    ]);

    const createRequest = buildPlanaDaytonaCreateRequest({
      environmentId,
      orgId: "org_123",
      ownerUserId: "user_123",
      providerInstanceId: "plana-prod-acme",
      relayUrl: "https://relay.planasolutions.ai",
    });
    expect(createRequest).toMatchObject({
      environmentId,
      providerKind: "daytona_v2",
      providerInstanceId: "plana-prod-acme",
      region: "us-east-ash-1",
      persistent: true,
      storageMounts: [{ mountPath: "/mnt/plana" }],
      labels: {
        "plana.org_id": "org_123",
        "t3.environment_id": "env-user-sandbox-1",
        "t3.user_id": "user_123",
      },
    });
  });

  it("checks for the server by the pid it records itself, quoting the state dir", () => {
    const environmentId = EnvironmentId.make("env-user-sandbox-1");
    expect(
      buildT3ServerCheckArgv({ environmentId, localStateRoot: "/tmp/it's; rm -rf $HOME" }),
    ).toEqual([
      "bash",
      "-c",
      `pid=$(grep -o '"pid":[0-9]*' '/tmp/it'\\''s; rm -rf $HOME/env-user-sandbox-1/userdata/server-runtime.json' 2>/dev/null | cut -d: -f2) && [ -n "$pid" ] && grep -qa -- --base-dir "/proc/$pid/cmdline"`,
    ]);
  });

  it("reads what t3 connect --for --json prints", () => {
    // Pretty-printed, with fields the sandbox does not use.
    const pending = JSON.stringify(
      {
        requestId: "hr_1",
        status: "pending",
        code: "ABCD-EFGH",
        for: "o***@example.com",
        expiresAt: "2026-12-15T00:00:00.000Z",
        lastError: null,
        service: "Background service not ready.",
      },
      null,
      2,
    );
    expect(decodeConnectRequestOutput(`${pending}\n`)).toEqual(
      Option.some({ requestId: "hr_1", status: "pending", code: "ABCD-EFGH" }),
    );
    expect(
      decodeConnectRequestOutput(
        JSON.stringify({ status: "already_linked", message: "Nothing changed." }),
      ),
    ).toEqual(Option.some({ status: "already_linked" }));
    expect(decodeConnectRequestOutput("No T3 Connect request on this machine.")).toEqual(
      Option.none(),
    );
  });

  it("derives org Daytona v2 + R2 + Archil plan and builds inline Dockerfile & Alchemy stacks", () => {
    const plan = buildDaytonaOrgProvisioningPlan({
      orgId: "org_acme_01",
      orgSlug: "Acme Corp!",
      stage: "prod",
    });

    expect(plan).toEqual({
      orgId: "org_acme_01",
      providerKind: "daytona_v2",
      providerInstanceId: "plana-prod-acme-corp",
      daytonaProject: {
        name: "plana-prod-acme-corp",
        region: "us-east-ash-1",
        apiKeyName: "plana-prod-acme-corp-runtime",
        permissions: [...DAYTONA_ORG_RUNTIME_KEY_PERMISSIONS],
      },
      sharedStorage: {
        r2BucketName: "plana-prod-acme-corp-storage",
        archilDiskName: "plana-prod-acme-corp-disk",
        archilRegion: ARCHIL_DEFAULT_REGION,
        archilMountMode: ARCHIL_DEFAULT_MOUNT_MODE,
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

    const inlineDockerfile = buildPlanaSandboxDockerfile({
      t3CodePackage: "@plana-solutions/t3",
    });
    expect(typeof inlineDockerfile.content).toBe("string");
    const content = String(inlineDockerfile.content);
    expect(content).toContain(`cloudflared/releases/download/${SANDBOX_CLOUDFLARED_VERSION}`);
    expect(content).toContain("https://archil.com/install");
    expect(content).toContain("@plana-solutions/t3");
    expect(content).not.toContain("EXPOSE");
    expect(content).not.toContain("COPY ");

    const orgStack = makePlanaDaytonaOrgStack({
      orgId: "org_acme_01",
      orgSlug: "Acme Corp!",
      stage: "prod",
    });
    expect(Effect.isEffect(orgStack)).toBe(true);
    expect(orgStack.stackName).toBe("PlanaOrg-plana-prod-acme-corp");
    expect(Layer.isLayer(orgStack.providers)).toBe(true);
    expect(Layer.isLayer(orgStack.state)).toBe(true);

    const imageStack = makePlanaSandboxImageStack({
      stage: "prod",
      t3CodePackage: "@plana-solutions/t3",
    });
    expect(Effect.isEffect(imageStack)).toBe(true);
    expect(imageStack.stackName).toBe("PlanaImage-plana-t3-sandbox-prod");
    expect(Layer.isLayer(imageStack.providers)).toBe(true);
    expect(Layer.isLayer(imageStack.state)).toBe(true);
  });
});

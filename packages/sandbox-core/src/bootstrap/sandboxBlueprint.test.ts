import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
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
  buildT3ConnectLinkArgv,
  buildT3LinkThenServeArgv,
  buildT3LinkThenServeCheckArgv,
  buildT3LinkThenServeLockArgv,
  buildT3ServerArgv,
  isConnectLinkAuthorizedWithoutPrompt,
  parseConnectLinkPrompt,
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
  it("builds container env, Archil/t3 argv, and parses t3 connect link --headless output", () => {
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

    expect(buildT3ConnectLinkArgv({ environmentId })).toEqual([
      "t3",
      "connect",
      "link",
      "--headless",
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

    expect(
      parseConnectLinkPrompt(
        [
          "Sign in to T3 Connect. Open on any device:",
          "  https://accounts.clerk.dev/oauth/device?user_code=WXYZ-1234",
          "Code: WXYZ-1234",
          "Waiting for approval. Expires in 10 min. Ctrl+C cancels.",
        ].join("\n"),
      ),
    ).toEqual({
      verificationUri: "https://accounts.clerk.dev/oauth/device?user_code=WXYZ-1234",
      userCode: "WXYZ-1234",
    });
    expect(parseConnectLinkPrompt("still starting...")).toBeUndefined();
    expect(
      parseConnectLinkPrompt(
        [
          "Sign in to T3 Connect. Open on any device:",
          "  https://accounts.clerk.dev/oauth/device?user_code=WXYZ-1234",
          "Code: WXYZ-12",
        ].join("\n"),
      ),
    ).toBeUndefined();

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

  it("builds one link-then-serve process and quotes every path for the shell", () => {
    const environmentId = EnvironmentId.make("env-user-sandbox-1");
    const linkThenServe = buildT3LinkThenServeArgv({ environmentId, ownerUserId: "user_owner" });
    expect(linkThenServe.slice(0, 2)).toEqual(["bash", "-lc"]);
    // Link, then check who linked, then serve: another account is signed out and no server starts.
    const [beforeScript, afterScript] = linkThenServe[2]!.split(/ node -e '[^']+' /u);
    expect(beforeScript).toBe(
      "echo $$ > '/var/lib/t3/env-user-sandbox-1/userdata/link-then-serve.pid'; " +
        "'t3' 'connect' 'link' '--headless' '--base-dir' '/var/lib/t3/env-user-sandbox-1' & link=$!; " +
        `trap 'kill "$link" 2>/dev/null; exit 143' TERM; wait "$link" || exit 1; ` +
        "if ! T3_SANDBOX_OWNER_USER_ID='user_owner'",
    );
    expect(afterScript).toBe(
      "'/var/lib/t3/env-user-sandbox-1/userdata/secrets/cloud-cli-oauth-token.bin'; then " +
        "echo 'Linked by another account; signing out.' >&2; " +
        "'t3' 'connect' 'logout' '--base-dir' '/var/lib/t3/env-user-sandbox-1'; exit 1; fi; " +
        "exec 't3' '--host' '127.0.0.1' '--port' '3773' '--base-dir' '/var/lib/t3/env-user-sandbox-1' '--no-browser'",
    );

    const hostile = { environmentId, localStateRoot: "/tmp/it's; rm -rf $HOME" };
    const quotedRoot = `'/tmp/it'\\''s; rm -rf $HOME/env-user-sandbox-1`;
    const hostileCommand = buildT3LinkThenServeArgv({
      ...hostile,
      ownerUserId: "user_'; touch /tmp/pwned; '",
    })[2];
    expect(hostileCommand).toContain(`'--base-dir' ${quotedRoot}' &`);
    expect(hostileCommand).toContain(
      `T3_SANDBOX_OWNER_USER_ID='user_'\\''; touch /tmp/pwned; '\\''' node -e`,
    );
    expect(buildT3LinkThenServeCheckArgv(hostile)).toEqual([
      "bash",
      "-c",
      `pid=$(cat ${quotedRoot}/userdata/link-then-serve.pid' 2>/dev/null) && grep -qa -- --base-dir "/proc/$pid/cmdline"`,
    ]);
    expect(buildT3LinkThenServeCheckArgv({ environmentId, stop: true })[2]).toBe(
      `pid=$(cat '/var/lib/t3/env-user-sandbox-1/userdata/link-then-serve.pid' 2>/dev/null) && grep -qa -- --base-dir "/proc/$pid/cmdline" && kill "$pid"; ` +
        "rm -f '/var/lib/t3/env-user-sandbox-1/userdata/link-then-serve.pid' '/var/lib/t3/env-user-sandbox-1/userdata/link-then-serve.prompt'",
    );

    const lock = "'/var/lib/t3/env-user-sandbox-1/userdata/link-then-serve.lock'";
    expect(buildT3LinkThenServeLockArgv({ environmentId })).toEqual([
      "bash",
      "-c",
      `mkdir ${lock} 2>/dev/null && exit 0; ` +
        `age=$(( $(date +%s) - $(stat -c %Y ${lock} 2>/dev/null || echo 0) )); ` +
        `[ "$age" -gt 60 ] && rmdir ${lock} 2>/dev/null; mkdir ${lock} 2>/dev/null`,
    ]);
    expect(buildT3LinkThenServeLockArgv({ environmentId, release: true })[2]).toBe(
      `rmdir ${lock} 2>/dev/null; true`,
    );

    // A cached credential: authorized with no code to approve.
    expect(isConnectLinkAuthorizedWithoutPrompt("T3 Connect\n\n✓ Authorized as a@b.c\n")).toBe(
      true,
    );
    expect(isConnectLinkAuthorizedWithoutPrompt("T3 Connect\n")).toBe(false);
    expect(
      isConnectLinkAuthorizedWithoutPrompt(
        "  https://clerk.example/device\nCode: ABCD\n✓ Authorized as a@b.c\n",
      ),
    ).toBe(false);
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

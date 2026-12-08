import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId } from "@t3tools/contracts";
import { CLOUDFLARED_VERSION } from "@t3tools/shared/relayClient";

import {
  SANDBOX_CLOUDFLARED_PATH,
  SANDBOX_DEFAULT_PORT,
  SANDBOX_LOCAL_STATE_ROOT,
  SANDBOX_LOOPBACK_HOST,
  buildSandboxContainerEnv,
  buildT3ConnectGrantArgv,
  planaSandboxInput,
  sandboxStateBaseDir,
} from "./sandboxBlueprint.ts";
import { planaSandboxImageBuildArgs } from "./sandboxImage.ts";

describe("sandbox blueprint", () => {
  it("bakes in the cloudflared release the server pins", () => {
    expect(planaSandboxImageBuildArgs().CLOUDFLARED_URL).toContain(
      `/download/${CLOUDFLARED_VERSION}/cloudflared-linux-amd64`,
    );
  });

  it("builds container env and the t3 connect --for request", () => {
    const environmentId = EnvironmentId.make("env-user-sandbox-1");
    const expectedHome = sandboxStateBaseDir(environmentId, SANDBOX_LOCAL_STATE_ROOT);
    expect(expectedHome).toBe("/var/lib/t3/env-user-sandbox-1");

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
      T3CODE_ENVIRONMENT_ID: "env-user-sandbox-1",
      PLANA_ORG_ID: "org_123",
    });
    expect(
      buildSandboxContainerEnv({
        environmentId,
        orgId: "org_123",
        relayUrl: "https://relay.planasolutions.ai",
        backup: { credentialsUrl: "https://backup.example", token: "env-user-sandbox-1.mac" },
      }),
    ).toEqual({
      ...env,
      PLANA_BACKUP_CREDENTIALS_URL: "https://backup.example",
      PLANA_BACKUP_TOKEN: "env-user-sandbox-1.mac",
    });

    expect(buildT3ConnectGrantArgv({ environmentId, linkGrant: "grant-1" })).toEqual([
      "t3",
      "connect",
      "--grant",
      "grant-1",
      "--json",
      "--base-dir",
      "/var/lib/t3/env-user-sandbox-1",
    ]);

    const sandboxInput = planaSandboxInput({
      environmentId,
      orgId: "org_123",
      ownerUserId: "user_123",
      relayUrl: "https://relay.planasolutions.ai",
    });
    expect(sandboxInput).toMatchObject({
      regionId: "earth",
      persistent: true,
      lifecyclePolicy: { onIdleTimeout: "pause", onTimeout: "pause", wakeOnRequest: false },
      env,
      labels: {
        "plana.org_id": "org_123",
        "t3.environment_id": "env-user-sandbox-1",
        "t3.user_id": "user_123",
      },
    });
  });
});

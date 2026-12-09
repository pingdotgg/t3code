import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId } from "@t3tools/contracts";
import { CLOUDFLARED_VERSION } from "@t3tools/shared/relayClient";

import { buildT3ConnectGrantArgv, planaSandboxInput } from "./sandboxBlueprint.ts";
import { planaSandboxImageBuildArgs } from "./sandboxImage.ts";

describe("sandbox blueprint", () => {
  it("bakes in the cloudflared release the server pins", () => {
    expect(planaSandboxImageBuildArgs().CLOUDFLARED_URL).toContain(
      `/download/${CLOUDFLARED_VERSION}/cloudflared-linux-amd64`,
    );
  });

  it("builds the sandbox input and the t3 connect --grant command", () => {
    const environmentId = EnvironmentId.make("env-user-sandbox-1");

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
      extraEnv: { T3CODE_POLICY_URL: "https://policy.example.com", T3CODE_HOME: "/elsewhere" },
    });
    expect(sandboxInput).toMatchObject({
      regionId: "earth",
      persistent: true,
      lifecyclePolicy: { onIdleTimeout: "pause", onTimeout: "pause", wakeOnRequest: false },
      env: {
        T3CODE_POLICY_URL: "https://policy.example.com",
        T3CODE_HOST: "127.0.0.1",
        T3CODE_PORT: "3773",
        T3CODE_HOME: "/var/lib/t3/env-user-sandbox-1",
        T3CODE_NO_BROWSER: "true",
        T3CODE_RELAY_URL: "https://relay.planasolutions.ai",
        T3CODE_CLOUDFLARED_PATH: "/usr/local/bin/cloudflared",
        T3CODE_ENVIRONMENT_ID: "env-user-sandbox-1",
      },
      labels: {
        "plana.org_id": "org_123",
        "t3.environment_id": "env-user-sandbox-1",
        "t3.user_id": "user_123",
      },
    });
    expect(sandboxInput.env).not.toHaveProperty("PLANA_BACKUP_TOKEN");
  });
});

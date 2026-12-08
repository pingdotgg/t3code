import { describe, expect, it } from "vite-plus/test";
import { EnvironmentId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { CLOUDFLARED_VERSION } from "@t3tools/shared/relayClient";

import {
  SANDBOX_CLOUDFLARED_PATH,
  SANDBOX_DEFAULT_PORT,
  SANDBOX_LOCAL_STATE_ROOT,
  SANDBOX_LOOPBACK_HOST,
  buildSandboxContainerEnv,
  buildT3ConnectRequestArgv,
  decodeConnectRequestOutput,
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

    expect(buildT3ConnectRequestArgv({ environmentId, email: "owner@example.com" })).toEqual([
      "t3",
      "connect",
      "--for",
      "owner@example.com",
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
      regionId: "us-east-ash-1",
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
});

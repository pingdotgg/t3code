import { describe, expect, it } from "vite-plus/test";

import { run } from "./deploy-relay-preflight.ts";
import { captureCore, specificationError } from "./preflightTesting.ts";

const env = {
  T3CODE_CLERK_PUBLISHABLE_KEY: `pk_live_${btoa("accounts.fork.example.test$")}`,
  T3CODE_CLERK_JWT_TEMPLATE: "t3-relay",
  T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: "oauth_fork",
  T3CODE_RELAY_URL: "https://relay.fork.example.test",
  CLERK_JWT_AUDIENCE: "relay",
  RELAY_API_ZONE_NAME: "fork.example.test",
  RELAY_TUNNEL_ZONE_NAME: "Tunnel.Example.test",
};

describe("deploy relay preflight", () => {
  it("resolves the relay deployment from fork Connect settings", () => {
    const core = captureCore();
    run({ core, env });
    expect(core.outputs).toEqual({
      domain: "relay.fork.example.test",
      apiZone: "fork.example.test",
      tunnelZone: "tunnel.example.test",
      clerkPublishableKey: env.T3CODE_CLERK_PUBLISHABLE_KEY,
    });
  });

  it.each([
    [{ T3CODE_RELAY_URL: "" }, "Set all four Connect settings for the fork together."],
    [
      {
        T3CODE_CLERK_PUBLISHABLE_KEY: "",
        T3CODE_CLERK_JWT_TEMPLATE: "",
        T3CODE_CLERK_CLI_OAUTH_CLIENT_ID: "",
        T3CODE_RELAY_URL: "",
      },
      "Configure the fork Connect client settings and Clerk JWT audience before deploying.",
    ],
    [
      { CLERK_JWT_AUDIENCE: " " },
      "Configure the fork Connect client settings and Clerk JWT audience before deploying.",
    ],
    [
      { T3CODE_RELAY_URL: "https://relay.t3.codes" },
      "T3CODE_RELAY_URL must be a fork-owned HTTPS domain origin.",
    ],
    [
      { T3CODE_CLERK_PUBLISHABLE_KEY: `pk_live_${btoa("clerk.t3.codes$")}` },
      "T3CODE_CLERK_PUBLISHABLE_KEY must be from the fork-owned Clerk instance.",
    ],
    [
      { T3CODE_CLERK_PASSKEY_RP_DOMAINS: "clerk.t3.codes" },
      "T3CODE_CLERK_PASSKEY_RP_DOMAINS must use fork-owned domains.",
    ],
    [
      { T3CODE_MOBILE_UPDATES_ENABLED: "false" },
      "T3CODE_MOBILE_UPDATES_ENABLED must be unset, 0, or 1.",
    ],
    [{ T3CODE_DISTRIBUTION: "upstream" }, "T3CODE_DISTRIBUTION must be unset or fork"],
    [
      { RELAY_API_ZONE_NAME: "t3.codes" },
      "Set both relay DNS zones to fork-owned Cloudflare zones.",
    ],
    [
      { RELAY_TUNNEL_ZONE_NAME: "tunnel.t3.codes" },
      "Set both relay DNS zones to fork-owned Cloudflare zones.",
    ],
    [{ RELAY_TUNNEL_ZONE_NAME: "" }, "Set both relay DNS zones to fork-owned Cloudflare zones."],
    [
      { RELAY_API_ZONE_NAME: "https://fork.example.test" },
      "Set both relay DNS zones to fork-owned Cloudflare zones.",
    ],
    [
      { RELAY_API_ZONE_NAME: "other.example.test" },
      "The fork relay origin must use a hostname in the relay API zone.",
    ],
  ])("rejects %j", (overrides, message) => {
    const core = captureCore();
    expect(specificationError(() => run({ core, env: { ...env, ...overrides } }))).toContain(
      message,
    );
    expect(core.outputs).toEqual({});
  });
});

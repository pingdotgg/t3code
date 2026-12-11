import { assert, it } from "@effect/vitest";
import { ProviderDriverKind, type ManagedPolicyDocument } from "@t3tools/contracts";

import { aiGatewayAnthropicBaseUrl, applyAiGatewayPolicy } from "./aiGateway.ts";

const claude = ProviderDriverKind.make("claudeAgent");
const codex = ProviderDriverKind.make("codex");

const baseDocument: ManagedPolicyDocument = {
  schemaVersion: 1,
  organization: "Acme Fastigheter",
  ui: { shell: "plana" },
};

const gatewayContext = {
  accountId: "cf-account-123",
  gatewayId: "plana",
  gatewayToken: "cf-aig-run-token",
  orgId: "org_acme_1",
};

it("overlays Claude Code AI Gateway pins with org attribution and no x-api-key", () => {
  const effective = applyAiGatewayPolicy(baseDocument, gatewayContext);
  const claudePin = effective.limits?.providers?.instances?.[claude];
  assert.isDefined(claudePin);
  assert.equal(claudePin?.locked, true);
  assert.deepEqual(claudePin?.environment, [
    {
      name: "ANTHROPIC_BASE_URL",
      value: aiGatewayAnthropicBaseUrl(gatewayContext),
    },
    {
      name: "ANTHROPIC_API_KEY",
      value: "",
    },
    {
      name: "ANTHROPIC_AUTH_TOKEN",
      value: "plana-ai-gateway",
    },
    {
      name: "ANTHROPIC_CUSTOM_HEADERS",
      value: [
        "cf-aig-authorization: Bearer cf-aig-run-token",
        'cf-aig-metadata: {"orgId":"org_acme_1"}',
        "cf-aig-no-wholesale: true",
      ].join("\n"),
      sensitive: true,
    },
  ]);
});

it("preserves unrelated org provider pins while forcing gateway env vars and lock", () => {
  const withOrgPins: ManagedPolicyDocument = {
    ...baseDocument,
    limits: {
      providers: {
        instances: {
          [claude]: {
            locked: false,
            launchArgs: "--verbose",
            environment: [
              { name: "CUSTOM_FLAG", value: "1" },
              { name: "ANTHROPIC_BASE_URL", value: "https://rogue.example" },
              { name: "anthropic_api_key", value: "sk-ant-rogue" },
            ],
          },
        },
      },
    },
  };

  const effective = applyAiGatewayPolicy(withOrgPins, gatewayContext);
  const claudePin = effective.limits?.providers?.instances?.[claude];
  assert.equal(claudePin?.locked, true);
  assert.equal(claudePin?.launchArgs, "--verbose");
  assert.deepEqual(
    claudePin?.environment?.map((variable) => variable.name),
    [
      "CUSTOM_FLAG",
      "ANTHROPIC_BASE_URL",
      "ANTHROPIC_API_KEY",
      "ANTHROPIC_AUTH_TOKEN",
      "ANTHROPIC_CUSTOM_HEADERS",
    ],
  );
  assert.equal(
    claudePin?.environment?.find((variable) => variable.name === "ANTHROPIC_BASE_URL")?.value,
    "https://gateway.ai.cloudflare.com/v1/cf-account-123/plana/anthropic",
  );
  assert.equal(
    claudePin?.environment?.find((variable) => variable.name === "ANTHROPIC_API_KEY")?.value,
    "",
  );
});

it("skips Claude Code AI Gateway overlay when claudeAgent is disallowed by allowedDrivers", () => {
  const codexOnlyPolicy: ManagedPolicyDocument = {
    ...baseDocument,
    limits: {
      providers: {
        allowedDrivers: [codex],
      },
    },
  };

  const effective = applyAiGatewayPolicy(codexOnlyPolicy, gatewayContext);
  assert.deepEqual(effective, codexOnlyPolicy);
});

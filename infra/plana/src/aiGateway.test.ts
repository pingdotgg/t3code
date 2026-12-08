import { it, assert } from "@effect/vitest";
import { ProviderDriverKind, type ManagedPolicyDocument } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";

import {
  MANAGED_AI_GATEWAY_PROVIDERS,
  aiGatewayIdForStage,
  aiGatewayProviderBaseUrl,
  applyAiGatewayPolicy,
  resolveEnabledAiGatewayProviders,
  type ManagedAiGatewayProvider,
} from "./aiGateway.ts";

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

it("derives stage-scoped Cloudflare AI Gateway IDs", () => {
  assert.equal(aiGatewayIdForStage("prod"), "plana");
  assert.equal(aiGatewayIdForStage("dev"), "plana-dev");
  assert.equal(aiGatewayIdForStage("Preview/EU 1"), "plana-preview-eu-1");
});

it("overlays Claude Code AI Gateway pins with org attribution and no x-api-key", () => {
  const effective = applyAiGatewayPolicy(baseDocument, gatewayContext);
  const claudePin = effective.limits?.providers?.instances?.[claude];
  assert.isDefined(claudePin);
  assert.equal(claudePin?.locked, true);
  assert.deepEqual(claudePin?.environment, [
    {
      name: "ANTHROPIC_BASE_URL",
      value: aiGatewayProviderBaseUrl(gatewayContext, "anthropic"),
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

it("skips providers disallowed by limits.providers.allowedDrivers and supports extra catalog entries", () => {
  const codexProvider: ManagedAiGatewayProvider = {
    id: "OpenAi",
    driver: codex,
    providerSlug: "openai",
    secretName: "OPENAI_API_KEY",
    buildEnvironment: (context) => [
      { name: "OPENAI_BASE_URL", value: aiGatewayProviderBaseUrl(context, "openai") },
      { name: "OPENAI_API_KEY", value: context.gatewayToken, sensitive: true },
    ],
  };
  const catalog = [...MANAGED_AI_GATEWAY_PROVIDERS, codexProvider];
  const codexOnlyPolicy: ManagedPolicyDocument = {
    ...baseDocument,
    limits: {
      providers: {
        allowedDrivers: [codex],
      },
    },
  };

  const effective = applyAiGatewayPolicy(codexOnlyPolicy, gatewayContext, catalog);
  assert.isUndefined(effective.limits?.providers?.instances?.[claude]);
  assert.equal(effective.limits?.providers?.instances?.[codex]?.locked, true);
  assert.deepEqual(effective.limits?.providers?.instances?.[codex]?.environment, [
    {
      name: "OPENAI_BASE_URL",
      value: "https://gateway.ai.cloudflare.com/v1/cf-account-123/plana/openai",
    },
    { name: "OPENAI_API_KEY", value: "cf-aig-run-token", sensitive: true },
  ]);
});

it.effect(
  "resolves PLANA_AI_GATEWAY_PROVIDERS by driver or slug, supports kill-switch, and rejects typos",
  () =>
    Effect.gen(function* () {
      assert.deepEqual(
        yield* resolveEnabledAiGatewayProviders(undefined),
        MANAGED_AI_GATEWAY_PROVIDERS,
      );
      assert.deepEqual(yield* resolveEnabledAiGatewayProviders("none"), []);
      assert.deepEqual(yield* resolveEnabledAiGatewayProviders("  "), []);
      assert.deepEqual(
        yield* resolveEnabledAiGatewayProviders("anthropic"),
        MANAGED_AI_GATEWAY_PROVIDERS,
      );
      assert.deepEqual(
        yield* resolveEnabledAiGatewayProviders("claudeAgent, anthropic"),
        MANAGED_AI_GATEWAY_PROVIDERS,
      );

      const invalid = yield* Effect.exit(resolveEnabledAiGatewayProviders("claudeAgent,typo"));
      assert.isTrue(Exit.isFailure(invalid));
    }),
);

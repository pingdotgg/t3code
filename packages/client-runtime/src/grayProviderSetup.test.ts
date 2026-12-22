import {
  ProviderDriverKind,
  ProviderInstanceId,
  SecretProviderId,
  type ManagedPolicySummary,
  type SecretReference,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  buildGrayAgentProviderMutation,
  defaultGrayAgentHomePath,
  GRAY_CLAUDE_SETTINGS_PATH,
  GRAY_CLIENT_OPENAI_BASE_URL,
  GRAY_CLIENT_ORIGIN,
  GRAY_CLOUD_OPENAI_BASE_URL,
  GRAY_CLOUD_ORIGIN,
  grayEndpointLabel,
  grayTextGeneratorModeFromUrl,
  isGrayEndpointUrl,
} from "./grayProviderSetup.ts";

describe("Gray URL classification", () => {
  it("recognizes Gray Cloud and Gray Client endpoints", () => {
    expect(isGrayEndpointUrl(GRAY_CLOUD_ORIGIN)).toBe(true);
    expect(isGrayEndpointUrl(GRAY_CLOUD_OPENAI_BASE_URL)).toBe(true);
    expect(isGrayEndpointUrl("https://gray.ai/v1")).toBe(true);
    expect(grayEndpointLabel(GRAY_CLOUD_OPENAI_BASE_URL)).toBe("Gray");
    expect(grayTextGeneratorModeFromUrl(GRAY_CLOUD_OPENAI_BASE_URL)).toBe("cloud");

    expect(isGrayEndpointUrl(GRAY_CLIENT_ORIGIN)).toBe(true);
    expect(isGrayEndpointUrl(GRAY_CLIENT_OPENAI_BASE_URL)).toBe(true);
    expect(isGrayEndpointUrl("http://localhost:8784/v1")).toBe(true);
    expect(isGrayEndpointUrl("http://[::1]:8784/v1")).toBe(true);
    expect(grayEndpointLabel(GRAY_CLIENT_OPENAI_BASE_URL)).toBe("Gray Client");
    expect(grayTextGeneratorModeFromUrl(GRAY_CLIENT_OPENAI_BASE_URL)).toBe("client");

    expect(isGrayEndpointUrl("https://openrouter.ai/api/v1")).toBe(false);
    expect(isGrayEndpointUrl("http://127.0.0.1:11434/v1")).toBe(false);
    expect(grayEndpointLabel("https://notgray.ai/v1")).toBeNull();
  });
});

describe("buildGrayAgentProviderMutation", () => {
  it("builds isolated Claude Code cloud and existing CLI mutations", () => {
    const cloud = buildGrayAgentProviderMutation({
      providerInstances: {},
      policy: undefined,
      draft: {
        driver: "claudeAgent",
        mode: "cloud",
        apiKey: "gray_key_secret",
      },
    });
    expect("mutation" in cloud).toBe(true);
    if (!("mutation" in cloud)) return;
    expect(cloud.mutation).toEqual({
      operation: "create",
      instanceId: ProviderInstanceId.make("claudeAgent_gray"),
      instance: {
        driver: ProviderDriverKind.make("claudeAgent"),
        displayName: "Claude (Gray)",
        enabled: true,
        config: { homePath: "~/.claude-gray" },
        environment: [
          { name: "ANTHROPIC_BASE_URL", value: GRAY_CLOUD_ORIGIN, sensitive: false },
          { name: "ANTHROPIC_AUTH_TOKEN", value: "gray_key_secret", sensitive: true },
          { name: "ANTHROPIC_API_KEY", value: "", sensitive: false },
          { name: "CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY", value: "1", sensitive: false },
          { name: "CLAUDE_CODE_USE_BEDROCK", value: "", sensitive: false },
          { name: "CLAUDE_CODE_USE_VERTEX", value: "", sensitive: false },
          { name: "CLAUDE_CODE_USE_FOUNDRY", value: "", sensitive: false },
          { name: "CLAUDE_CODE_USE_ANTHROPIC_AWS", value: "", sensitive: false },
          { name: "CLAUDE_CODE_USE_MANTLE", value: "", sensitive: false },
        ],
      },
    });

    const existing = buildGrayAgentProviderMutation({
      providerInstances: {
        [ProviderInstanceId.make("claudeAgent_gray")]: {
          driver: ProviderDriverKind.make("claudeAgent"),
        },
      },
      policy: undefined,
      draft: {
        driver: "claudeAgent",
        mode: "existing",
        apiKey: "",
      },
    });
    expect("mutation" in existing).toBe(true);
    if (!("mutation" in existing)) return;
    expect(existing.mutation.instanceId).toBe("claudeAgent_gray_2");
    if (existing.mutation.operation !== "create") return;
    expect(existing.mutation.instance.config).toEqual({
      homePath: "~/.claude-gray",
      launchArgs: `--settings ${GRAY_CLAUDE_SETTINGS_PATH}`,
    });
    expect(existing.mutation.instance.environment).toBeUndefined();
  });

  it("builds Codex mutations for Gray Client with SecretReference and existing profile", () => {
    const secretRef: SecretReference = {
      provider: SecretProviderId.make("onepassword"),
      reference: "op://Dev/Gray/token",
    };
    const client = buildGrayAgentProviderMutation({
      providerInstances: {},
      policy: undefined,
      draft: {
        driver: "codex",
        mode: "client",
        apiKey: secretRef,
      },
    });
    expect("mutation" in client).toBe(true);
    if (!("mutation" in client) || client.mutation.operation !== "create") return;
    expect(client.mutation.instanceId).toBe("codex_gray_client");
    expect(client.mutation.instance).toEqual({
      driver: ProviderDriverKind.make("codex"),
      displayName: "Codex (Gray Client)",
      enabled: true,
      config: {
        setupMode: "existing",
        homePath: "~/.codex-gray",
        launchArgs: `-c "model_provider=\\"gray\\"" -c "model_providers.gray={name=\\"Gray\\",base_url=\\"${GRAY_CLIENT_OPENAI_BASE_URL}\\",wire_api=\\"responses\\",env_key=\\"GRAY_API_KEY\\"}"`,
      },
      environment: [{ name: "GRAY_API_KEY", value: secretRef, sensitive: true }],
    });

    expect(defaultGrayAgentHomePath("codex", "existing")).toBe("");
    const existing = buildGrayAgentProviderMutation({
      providerInstances: {},
      policy: undefined,
      draft: {
        driver: "codex",
        mode: "existing",
        apiKey: "",
        homePath: defaultGrayAgentHomePath("codex", "existing"),
      },
    });
    expect("mutation" in existing).toBe(true);
    if (!("mutation" in existing) || existing.mutation.operation !== "create") return;
    expect(existing.mutation.instance.config).toEqual({
      setupMode: "existing",
      launchArgs: "-p gray",
    });
  });

  it("builds OpenCode mutations with inline OPENCODE_CONFIG_CONTENT and validates keys/policies", () => {
    const openCode = buildGrayAgentProviderMutation({
      providerInstances: {},
      policy: undefined,
      draft: {
        driver: "opencode",
        mode: "cloud",
        apiKey: "gray_key_abc",
      },
    });
    expect("mutation" in openCode).toBe(true);
    if (!("mutation" in openCode) || openCode.mutation.operation !== "create") return;
    expect(openCode.mutation.instanceId).toBe("opencode_gray");
    const env = openCode.mutation.instance.environment ?? [];
    expect(env[0]).toEqual({ name: "GRAY_API_KEY", value: "gray_key_abc", sensitive: true });
    expect(JSON.parse(String(env[1]?.value))).toEqual({
      providers: {
        gray: {
          name: "Gray",
          package: "@opencode/ai/providers/openai-compatible",
          settings: {
            baseURL: GRAY_CLOUD_OPENAI_BASE_URL,
            apiKey: "{env:GRAY_API_KEY}",
          },
        },
      },
    });

    const missingKey = buildGrayAgentProviderMutation({
      providerInstances: {},
      policy: undefined,
      draft: { driver: "codex", mode: "cloud", apiKey: "   " },
    });
    expect("error" in missingKey).toBe(true);

    const policy: ManagedPolicySummary = {
      organization: "Acme",
      lockedSettings: [],
      limits: {
        providers: { allowedDrivers: [ProviderDriverKind.make("codex")] },
      },
    };
    const disallowed = buildGrayAgentProviderMutation({
      providerInstances: {},
      policy,
      draft: { driver: "claudeAgent", mode: "cloud", apiKey: "gray_key_1" },
    });
    expect("error" in disallowed).toBe(true);
  });
});

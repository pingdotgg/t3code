import {
  defaultInstanceIdForDriver,
  isManagedDriverAllowed,
  isManagedSettingPath,
  isSecretReference,
  ProviderDriverKind,
  ProviderInstanceId,
  type ManagedPolicySummary,
  type ProviderInstanceConfig,
  type ProviderInstanceEnvironmentVariable,
  type ProviderInstanceMutation,
  type SecretReference,
  type ServerSettings,
} from "@t3tools/contracts";
import { mSource, msg, type M } from "gt-i18n";

import { deriveAvailableInstanceId, deriveInstanceId } from "./providerInstanceIds.ts";

export const GRAY_CLOUD_ORIGIN = "https://api.gray.ai";
export const GRAY_CLOUD_OPENAI_BASE_URL = "https://api.gray.ai/v1";
export const GRAY_CLIENT_ORIGIN = "http://127.0.0.1:8784";
export const GRAY_CLIENT_OPENAI_BASE_URL = "http://127.0.0.1:8784/v1";
const GRAY_CLIENT_PORT = "8784";
export const GRAY_CLAUDE_SETTINGS_PATH = "~/.config/gray/claude-settings.json";
const GRAY_CLAUDE_CONFIG_DIR = "~/.claude-gray";
const GRAY_CODEX_HOME_PATH = "~/.codex-gray";
const GRAY_CODEX_PROFILE = "gray";
export const GRAY_DOCS_URL = "https://gray.ai/docs";
export const GRAY_KEYS_URL = "https://gray.ai/app/keys";

export const GRAY_AGENT_DRIVERS = ["claudeAgent", "codex", "opencode"] as const;
export type GrayAgentDriver = (typeof GRAY_AGENT_DRIVERS)[number];

export type GrayConnectionMode = "cloud" | "client" | "existing";
export type GrayTextGeneratorMode = "cloud" | "client";

interface GrayAgentSetupDraft {
  readonly driver: GrayAgentDriver;
  readonly mode: GrayConnectionMode;
  readonly apiKey: string | SecretReference;
  readonly displayName?: string;
  readonly instanceIdOverride?: string | null;
  readonly homePath?: string;
}

const INSTANCE_ID_PATTERN = /^[a-zA-Z][a-zA-Z0-9_-]*$/;

const GRAY_AGENT_DRIVER_LABELS: Readonly<Record<GrayAgentDriver, string>> = {
  claudeAgent: "Claude",
  codex: "Codex",
  opencode: "OpenCode",
};

const CLAUDE_CLEARED_CLOUD_ENV = [
  "CLAUDE_CODE_USE_BEDROCK",
  "CLAUDE_CODE_USE_VERTEX",
  "CLAUDE_CODE_USE_FOUNDRY",
  "CLAUDE_CODE_USE_ANTHROPIC_AWS",
  "CLAUDE_CODE_USE_MANTLE",
] as const;

function parseUrl(value: string | null | undefined): URL | null {
  const trimmed = value?.trim();
  if (!trimmed) return null;
  try {
    return new URL(trimmed);
  } catch {
    return null;
  }
}

function isGrayCloudUrl(value: string | null | undefined): boolean {
  const url = parseUrl(value);
  if (!url) return false;
  const host = url.hostname.toLowerCase();
  return host === "gray.ai" || host.endsWith(".gray.ai");
}

function isGrayClientUrl(value: string | null | undefined): boolean {
  const url = parseUrl(value);
  if (!url) return false;
  const host = url.hostname.toLowerCase();
  return (
    (host === "127.0.0.1" || host === "localhost" || host === "[::1]") &&
    url.port === GRAY_CLIENT_PORT
  );
}

export function isGrayEndpointUrl(value: string | null | undefined): boolean {
  return isGrayCloudUrl(value) || isGrayClientUrl(value);
}

export function grayEndpointLabel(value: string | null | undefined): "Gray" | "Gray Client" | null {
  if (isGrayCloudUrl(value)) return "Gray";
  if (isGrayClientUrl(value)) return "Gray Client";
  return null;
}

export function grayTextGeneratorBaseUrl(mode: GrayTextGeneratorMode): string {
  return mode === "client" ? GRAY_CLIENT_OPENAI_BASE_URL : GRAY_CLOUD_OPENAI_BASE_URL;
}

export function grayTextGeneratorModeFromUrl(baseUrl: string): GrayTextGeneratorMode | null {
  if (isGrayCloudUrl(baseUrl)) return "cloud";
  if (isGrayClientUrl(baseUrl)) return "client";
  return null;
}

export function isGrayAgentDriver(driver: string): driver is GrayAgentDriver {
  return (GRAY_AGENT_DRIVERS as ReadonlyArray<string>).includes(driver);
}

export function grayAgentDriverLabel(driver: GrayAgentDriver): string {
  return GRAY_AGENT_DRIVER_LABELS[driver];
}

export function defaultGrayAgentDisplayName(
  driver: GrayAgentDriver,
  mode: GrayConnectionMode,
): string {
  const suffix = mode === "client" ? "Gray Client" : "Gray";
  return `${GRAY_AGENT_DRIVER_LABELS[driver]} (${suffix})`;
}

export function defaultGrayAgentHomePath(
  driver: GrayAgentDriver,
  mode: GrayConnectionMode = "cloud",
): string {
  if (driver === "claudeAgent") return GRAY_CLAUDE_CONFIG_DIR;
  if (driver === "codex") return mode === "existing" ? "" : GRAY_CODEX_HOME_PATH;
  return "";
}

function buildClaudeGrayConfig(
  mode: GrayConnectionMode,
  apiKey: string | SecretReference,
  homePath: string,
): {
  readonly config: Record<string, unknown>;
  readonly environment: ReadonlyArray<ProviderInstanceEnvironmentVariable>;
} {
  const resolvedHomePath = homePath.trim() || GRAY_CLAUDE_CONFIG_DIR;
  if (mode === "existing") {
    return {
      config: {
        homePath: resolvedHomePath,
        launchArgs: `--settings ${GRAY_CLAUDE_SETTINGS_PATH}`,
      },
      environment: [],
    };
  }
  const baseUrl = mode === "client" ? GRAY_CLIENT_ORIGIN : GRAY_CLOUD_ORIGIN;
  return {
    config: { homePath: resolvedHomePath },
    environment: [
      { name: "ANTHROPIC_BASE_URL", value: baseUrl, sensitive: false },
      { name: "ANTHROPIC_AUTH_TOKEN", value: apiKey, sensitive: true },
      // Empty ANTHROPIC_API_KEY prevents an ambient key from overriding ANTHROPIC_AUTH_TOKEN.
      { name: "ANTHROPIC_API_KEY", value: "", sensitive: false },
      { name: "CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY", value: "1", sensitive: false },
      ...CLAUDE_CLEARED_CLOUD_ENV.map((name) => ({ name, value: "", sensitive: false })),
    ],
  };
}

function buildCodexGrayConfig(
  mode: GrayConnectionMode,
  apiKey: string | SecretReference,
  homePath: string,
): {
  readonly config: Record<string, unknown>;
  readonly environment: ReadonlyArray<ProviderInstanceEnvironmentVariable>;
} {
  if (mode === "existing") {
    const trimmedHomePath = homePath.trim();
    return {
      config: {
        setupMode: "existing",
        ...(trimmedHomePath ? { homePath: trimmedHomePath } : {}),
        launchArgs: `-p ${GRAY_CODEX_PROFILE}`,
      },
      environment: [],
    };
  }
  const baseUrl = mode === "client" ? GRAY_CLIENT_OPENAI_BASE_URL : GRAY_CLOUD_OPENAI_BASE_URL;
  const resolvedHomePath = homePath.trim() || GRAY_CODEX_HOME_PATH;
  const launchArgs = [
    'model_provider="gray"',
    `model_providers.gray={name="Gray",base_url=${JSON.stringify(baseUrl)},wire_api="responses",env_key="GRAY_API_KEY"}`,
  ]
    .map((value) => `-c ${JSON.stringify(value)}`)
    .join(" ");
  return {
    config: {
      setupMode: "existing",
      homePath: resolvedHomePath,
      launchArgs,
    },
    environment: [{ name: "GRAY_API_KEY", value: apiKey, sensitive: true }],
  };
}

function buildOpenCodeGrayConfig(
  mode: GrayConnectionMode,
  apiKey: string | SecretReference,
): {
  readonly config: Record<string, unknown>;
  readonly environment: ReadonlyArray<ProviderInstanceEnvironmentVariable>;
} {
  if (mode === "existing") {
    return {
      config: {},
      environment: [
        {
          name: "OPENCODE_CONFIG_CONTENT",
          value: JSON.stringify({ enabled_providers: ["gray"] }),
          sensitive: false,
        },
      ],
    };
  }
  const baseUrl = mode === "client" ? GRAY_CLIENT_OPENAI_BASE_URL : GRAY_CLOUD_OPENAI_BASE_URL;
  const inlineConfig = JSON.stringify({
    providers: {
      gray: {
        name: "Gray",
        package: "@opencode/ai/providers/openai-compatible",
        settings: {
          baseURL: baseUrl,
          apiKey: "{env:GRAY_API_KEY}",
        },
      },
    },
  });
  return {
    config: {},
    environment: [
      { name: "GRAY_API_KEY", value: apiKey, sensitive: true },
      { name: "OPENCODE_CONFIG_CONTENT", value: inlineConfig, sensitive: false },
    ],
  };
}

export function buildGrayAgentProviderMutation(
  input: {
    readonly providerInstances: ServerSettings["providerInstances"];
    readonly policy: ManagedPolicySummary | undefined;
    readonly draft: GrayAgentSetupDraft;
  },
  resolve: M = mSource,
): { readonly mutation: ProviderInstanceMutation } | { readonly error: string } {
  const { draft, policy, providerInstances } = input;
  const driverKind = ProviderDriverKind.make(draft.driver);
  if (!isManagedDriverAllowed(policy, driverKind)) {
    return {
      error: resolve(
        msg`${{ provider: grayAgentDriverLabel(draft.driver) }} is disabled by your organization's policy.`,
      ),
    };
  }

  const normalizedKey: string | SecretReference = isSecretReference(draft.apiKey)
    ? draft.apiKey
    : draft.apiKey.trim();
  if (
    draft.mode !== "existing" &&
    !isSecretReference(normalizedKey) &&
    normalizedKey.length === 0
  ) {
    return {
      error: resolve(
        draft.mode === "client"
          ? msg("Enter your Gray Client local API token.")
          : msg("Enter your Gray API key."),
      ),
    };
  }

  const existingIds = new Set<string>([
    defaultInstanceIdForDriver(ProviderDriverKind.make("codex")),
    defaultInstanceIdForDriver(ProviderDriverKind.make("claudeAgent")),
    ...Object.keys(providerInstances),
  ]);

  const displayName =
    draft.displayName?.trim() || defaultGrayAgentDisplayName(draft.driver, draft.mode);
  const override = draft.instanceIdOverride?.trim() ?? "";
  let rawInstanceId: string;
  if (override.length > 0) {
    if (override.length > 64) {
      return { error: resolve(msg("Instance ID must be 64 characters or fewer.")) };
    }
    if (!INSTANCE_ID_PATTERN.test(override)) {
      return {
        error: resolve(
          msg("Instance ID must start with a letter and use only letters, digits, '-', or '_'."),
        ),
      };
    }
    if (existingIds.has(override)) {
      return { error: resolve(msg`An instance named '${{ id: override }}' already exists.`) };
    }
    rawInstanceId = override;
  } else {
    const preferredBase =
      draft.mode === "client" ? `${draft.driver}_gray_client` : `${draft.driver}_gray`;
    rawInstanceId = deriveAvailableInstanceId(
      (candidate) => deriveInstanceId(driverKind, candidate) || preferredBase,
      draft.mode === "client" ? "gray_client" : "gray",
      existingIds,
    );
  }

  const instanceId = ProviderInstanceId.make(rawInstanceId);
  if (policy && isManagedSettingPath(policy, `providerInstances.${instanceId}`)) {
    return { error: resolve(msg`Managed by ${{ organization: policy.organization }}.`) };
  }

  const built =
    draft.driver === "claudeAgent"
      ? buildClaudeGrayConfig(draft.mode, normalizedKey, draft.homePath ?? "")
      : draft.driver === "codex"
        ? buildCodexGrayConfig(draft.mode, normalizedKey, draft.homePath ?? "")
        : buildOpenCodeGrayConfig(draft.mode, normalizedKey);

  const instance: ProviderInstanceConfig = {
    driver: driverKind,
    displayName,
    enabled: true,
    ...(Object.keys(built.config).length > 0 ? { config: built.config } : {}),
    ...(built.environment.length > 0 ? { environment: built.environment } : {}),
  };

  return {
    mutation: {
      operation: "create",
      instanceId,
      instance,
    },
  };
}

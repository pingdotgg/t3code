import effectPackageJson from "effect/package.json" with { type: "json" };

import { PROVIDER_PLUGIN_API_VERSION } from "./release.ts";

export const providerHostCompatibility = {
  hostApiVersion: PROVIDER_PLUGIN_API_VERSION,
  effectVersion: effectPackageJson.version,
} as const;

export const providerClientShareKeys = [
  "@t3tools/contracts",
  "@t3tools/plugin-api/release",
  "effect/Effect",
  "effect/Schema",
] as const;

export const providerNodeShareKeys = [
  ...providerClientShareKeys,
  "@t3tools/plugin-api/provider-preparation",
  "@effect/platform-node/NodeServices",
  "@t3tools/provider-acp/server/AcpSessionRuntime",
  "@t3tools/provider-core/server/IdAllocator",
  "@t3tools/provider-core/server/McpProviderSessions",
  "@t3tools/provider-core/server/ProviderAdapter",
  "@t3tools/provider-core/server/ProviderContinuationRequests",
  "@t3tools/provider-core/server/ProviderEventLoggers",
  "@t3tools/provider-core/server/ProviderHost",
  "@t3tools/provider-core/server/ProviderLatestVersions",
  "@t3tools/provider-core/server/managedProvider",
  "@t3tools/shared/AgentScope",
  "@t3tools/shared/HostProcess",
  "@t3tools/shared/shell",
  "effect-acp/client",
  "effect-acp/protocol",
  "@t3tools/provider-cursor/server/CursorAgentSdk",
  "@t3tools/provider-cursor/server/CursorSdk",
  "@t3tools/provider-cursor/server/CursorUsageAccounts",
  "@t3tools/provider-cursor/server/sdk",
  "effect/Array",
  "effect/Cache",
  "effect/Cause",
  "effect/Channel",
  "effect/Clock",
  "effect/Config",
  "effect/Context",
  "effect/DateTime",
  "effect/Deferred",
  "effect/Duration",
  "effect/Equal",
  "effect/Exit",
  "effect/Fiber",
  "effect/FileSystem",
  "effect/Layer",
  "effect/Option",
  "effect/Path",
  "effect/PlatformError",
  "effect/Predicate",
  "effect/Queue",
  "effect/Random",
  "effect/Ref",
  "effect/References",
  "effect/Result",
  "effect/SchemaAST",
  "effect/SchemaGetter",
  "effect/SchemaIssue",
  "effect/SchemaTransformation",
  "effect/Scope",
  "effect/Semaphore",
  "effect/Stream",
  "effect/SubscriptionRef",
  "effect/Tracer",
  "effect/crypto/SecureRandom",
  "effect/http/HttpClient",
  "effect/http/HttpClientRequest",
  "effect/http/HttpClientResponse",
  "effect/observability",
  "effect/process/ChildProcess",
  "effect/process/ChildProcessSpawner",
] as const;

export const providerShareConfig = (key: string) => ({
  singleton: true,
  strictVersion: true,
  requiredVersion:
    key.startsWith("effect/") || key.startsWith("@effect/")
      ? providerHostCompatibility.effectVersion
      : (false as const),
});

export const makeProviderHostShares = (modules: Readonly<Record<string, object>>) =>
  Object.fromEntries(
    Object.entries(modules).map(([key, module]) => {
      const shareConfig = providerShareConfig(key);
      return [
        key,
        {
          // Workspace compatibility is checked against the release's API before loading.
          version: shareConfig.requiredVersion || "0.0.0",
          lib: () => module,
          shareConfig,
        },
      ] as const;
    }),
  );

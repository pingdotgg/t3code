import type { AcpRegistrySettings } from "@t3tools/provider-acp-registry/settings";
import type { ProviderUsageReader } from "@t3tools/provider-core/server/usage";
import {
  scanOpenCodeFamilyUsage,
  type OpenCodeUsageFamily,
  type OpenCodeUsageReaderEnv,
} from "@t3tools/provider-opencode/server/usage";

/** Kilo is an OpenCode fork and keeps OpenCode's usage database under its own name. */
const KILO_USAGE_FAMILY: OpenCodeUsageFamily = {
  provider: "kilo",
  name: "kilo",
  label: "Kilo",
};

export const kiloUsageReader: ProviderUsageReader<AcpRegistrySettings, OpenCodeUsageReaderEnv> = {
  kind: "scan",
  provider: "kilo",
  // Kilo runs on the shared ACP registry driver, so its other agents must not be asked or scanned.
  appliesTo: ({ config }) => config?.source !== "local" && config?.agentId === "kilo",
  scan: (input) => scanOpenCodeFamilyUsage(KILO_USAGE_FAMILY, input),
};

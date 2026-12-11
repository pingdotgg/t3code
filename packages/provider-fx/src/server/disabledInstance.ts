import type {
  OrchestrationV2ProviderCapabilities,
  ProviderOptionDescriptor,
  ServerProviderModel,
} from "@t3tools/contracts";
import { AcpProviderCapabilitiesV2 } from "@t3tools/provider-acp/server/capabilities";
import { providerModelsFromSettings } from "@t3tools/provider-core/server/snapshotProbe";
import { createModelCapabilities } from "@t3tools/shared/model";

import type { FxSettings } from "../settings.ts";

// What a disabled instance reports, kept free of the adapter and ACP runtime so the server can
// build it without loading them.

/** T3's slug for "Default": the model `fx status` reports, never an fx model id. */
export const FX_DEFAULT_MODEL_SLUG = "default";
export const FX_EFFORT_CONFIG_ID = "effort";
export const FX_DEFAULT_EFFORT = "medium";

const FX_EFFORT_LABELS = {
  auto: "Auto",
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
} as const;

const FX_EFFORT_OPTION_DESCRIPTOR: ProviderOptionDescriptor = {
  id: FX_EFFORT_CONFIG_ID,
  label: "Effort",
  type: "select",
  options: Object.entries(FX_EFFORT_LABELS).map(([id, label]) => ({
    id,
    label,
    ...(id === FX_DEFAULT_EFFORT ? { isDefault: true } : {}),
  })),
};

export const FX_MODEL_CAPABILITIES = createModelCapabilities({
  optionDescriptors: [FX_EFFORT_OPTION_DESCRIPTOR],
});

export const fxDefaultModel = (defaultModel?: string): ServerProviderModel => ({
  slug: FX_DEFAULT_MODEL_SLUG,
  name: defaultModel === undefined ? "Default" : `Default (${defaultModel})`,
  isCustom: false,
  isDefault: true,
  capabilities: FX_MODEL_CAPABILITIES,
});

export const fxDisabledModels = (settings: FxSettings): ReadonlyArray<ServerProviderModel> =>
  providerModelsFromSettings([fxDefaultModel()], settings.customModels, FX_MODEL_CAPABILITIES);

export const FxProviderCapabilitiesV2 = {
  ...AcpProviderCapabilitiesV2,
  sessions: {
    ...AcpProviderCapabilitiesV2.sessions,
    supportsModelSwitchInSession: true,
  },
  threads: {
    ...AcpProviderCapabilitiesV2.threads,
    canReadThreadSnapshot: true,
  },
  tools: {
    ...AcpProviderCapabilitiesV2.tools,
    supportsMcpTools: true,
  },
  turns: {
    ...AcpProviderCapabilitiesV2.turns,
    // fx steers with text only; a steer with attachments restarts the turn.
    activeSteeringAcceptsAttachments: false,
  },
  checkpointing: {
    ...AcpProviderCapabilitiesV2.checkpointing,
    providerCanReadConversationSnapshot: true,
  },
  subagents: {
    ...AcpProviderCapabilitiesV2.subagents,
    supportsSubagents: true,
    emitsSubagentLifecycle: true,
  },
} satisfies OrchestrationV2ProviderCapabilities;

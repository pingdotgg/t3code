import type { ProviderOptionDescriptor } from "@t3tools/contracts/model";
import type { OrchestrationV2ProviderCapabilities } from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import { AcpProviderCapabilities } from "@t3tools/provider-acp/server/capabilities";

export const FX_DRIVER_KIND = ProviderDriverKind.make("fx");
/** T3's slug for "Default": the model `fx status` reports, never an fx model id. */
export const FX_DEFAULT_MODEL_SLUG = "default";
export const FX_MODE_CONFIG_ID = "mode";
export const FX_EFFORT_CONFIG_ID = "effort";
export const FX_DEFAULT_EFFORT = "medium";

export const FX_DEFAULT_EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;

const FX_EFFORT_LABELS = new Map<string, string>([
  ["auto", "Auto"],
  ["none", "None"],
  ["minimal", "Minimal"],
  ["low", "Low"],
  ["medium", "Medium"],
  ["high", "High"],
  ["xhigh", "Extra High"],
  ["max", "Max"],
]);

/**
 * Builds the Effort select descriptor for an fx model from the levels
 * `fx models --json` advertises. Always prepends `auto`; returns undefined
 * when the model advertises no effort levels.
 */
export function fxEffortOptionDescriptor(
  efforts: ReadonlyArray<string>,
): ProviderOptionDescriptor | undefined {
  const levels = efforts.filter((id) => id !== "auto");
  if (levels.length === 0) return undefined;
  const defaultEffort = levels.includes(FX_DEFAULT_EFFORT) ? FX_DEFAULT_EFFORT : "auto";
  return {
    id: FX_EFFORT_CONFIG_ID,
    label: "Effort",
    type: "select",
    options: ["auto", ...levels].map((id) => ({
      id,
      label: FX_EFFORT_LABELS.get(id) ?? id,
      ...(id === defaultEffort ? { isDefault: true } : {}),
    })),
  };
}

export const FX_SUPPORTED_RUNTIME_MODES = [
  "approval-required",
  "auto",
] as const satisfies ReadonlyArray<RuntimeMode>;
/** fx 0.0.14+; fx 0.0.13 has no such mode. */
export const FX_FULL_ACCESS_MODE_ID = "full-access";

/** A model on one fx backend (`gateway`, `google`, `codex`, `grok`, or a configured endpoint's id). */
export interface FxModelChoice {
  readonly backend: string | undefined;
  readonly model: string;
}

/** fx backend ids never contain `:`, so the first one ends the backend. */
export const fxModelSlug = (backend: string, model: string) => `${backend}:${model}`;

export const FxProviderCapabilities = {
  ...AcpProviderCapabilities,
  sessions: {
    ...AcpProviderCapabilities.sessions,
    supportsModelSwitchInSession: true,
  },
  threads: {
    ...AcpProviderCapabilities.threads,
    canReadThreadSnapshot: true,
  },
  tools: {
    ...AcpProviderCapabilities.tools,
    supportsMcpTools: true,
  },
  turns: {
    ...AcpProviderCapabilities.turns,
    // fx steers with text only; a steer with attachments restarts the turn.
    activeSteeringAcceptsAttachments: false,
  },
  checkpointing: {
    ...AcpProviderCapabilities.checkpointing,
    providerCanReadConversationSnapshot: true,
  },
  subagents: {
    ...AcpProviderCapabilities.subagents,
    supportsSubagents: true,
    emitsSubagentLifecycle: true,
  },
} satisfies OrchestrationV2ProviderCapabilities;

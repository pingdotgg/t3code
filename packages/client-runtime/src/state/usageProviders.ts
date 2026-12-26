import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts/model";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { UsageProviderKind } from "@t3tools/contracts/usage";

const provider = (driver: string, label?: string) => {
  const driverKind = ProviderDriverKind.make(driver);
  return { driverKind, label: label ?? PROVIDER_DISPLAY_NAMES[driverKind] ?? driver };
};

export const USAGE_PROVIDERS = {
  codex: provider("codex"),
  claude: provider("claudeAgent", "Claude Code"),
  grok: provider("grok"),
  cursor: provider("cursor"),
  opencode: provider("opencode"),
  antigravity: provider("antigravity"),
  pi: provider("pi"),
  githubCopilot: provider("githubCopilot"),
  muse: provider("muse"),
  acp: provider("acpRegistry", "ACP"),
} satisfies Record<
  UsageProviderKind,
  { readonly driverKind: ProviderDriverKind; readonly label: string }
>;

export const USAGE_PROVIDER_ORDER = Object.keys(USAGE_PROVIDERS) as UsageProviderKind[];

export function usageProviderForDriver(driver: string): UsageProviderKind | null {
  return USAGE_PROVIDER_ORDER.find((kind) => USAGE_PROVIDERS[kind].driverKind === driver) ?? null;
}

/** Colors that suit light and dark themes alike; each app picks its own neutrals for the rest. */
export const USAGE_PROVIDER_BRAND_COLORS = {
  claude: "#d97757",
  cursor: "#8b8b8b",
  opencode: "#5b9bbd",
  antigravity: "#8c7bd1",
  pi: "#4d9f8a",
  githubCopilot: "#be62bb",
  muse: "#0866ff",
  acp: "#c0699a",
} satisfies Partial<Record<UsageProviderKind, string>>;

/** Provider colors for charts drawn without a web theme's own neutrals. */
export function usageProviderColors(scheme: "light" | "dark"): Record<UsageProviderKind, string> {
  const dark = scheme === "dark";
  return {
    ...USAGE_PROVIDER_BRAND_COLORS,
    codex: dark ? "#e6e6e6" : "#3c3c43",
    grok: dark ? "#a1a1aa" : "#52525b",
  };
}

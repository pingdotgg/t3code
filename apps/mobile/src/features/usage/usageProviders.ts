import {
  PROVIDER_DISPLAY_NAMES,
  ProviderDriverKind,
  type UsageProviderKind,
} from "@t3tools/contracts";
import { useAppearancePreferences } from "../settings/appearance/AppearancePreferencesProvider";
import { providerColors } from "./providerColors";

export const PROVIDER_ORDER: readonly UsageProviderKind[] = [
  "codex",
  "claude",
  "grok",
  "cursor",
  "opencode",
  "antigravity",
  "pi",
  "muse",
  "dsh",
];

export function usageProviderKind(driver: string): UsageProviderKind | null {
  if (driver === "claudeAgent") return "claude";
  return PROVIDER_ORDER.find((kind) => kind === driver) ?? null;
}

export function usageProviderIconDriver(provider: UsageProviderKind): string {
  if (provider === "claude") return "claudeAgent";
  if (provider === "dsh") return "acpRegistry";
  return provider;
}

export const PROVIDER_LABEL: Record<UsageProviderKind, string> = {
  claude: "Claude Code",
  codex: "Codex",
  grok: PROVIDER_DISPLAY_NAMES[ProviderDriverKind.make("grok")] ?? "Grok",
  cursor: PROVIDER_DISPLAY_NAMES[ProviderDriverKind.make("cursor")] ?? "Grok Build",
  opencode: "OpenCode",
  antigravity: "Antigravity",
  pi: "Pi",
  muse: "Muse Code",
  dsh: "DeepSeek Harness",
};

export function useProviderColors(): Record<UsageProviderKind, string> {
  return providerColors(useAppearancePreferences().themeAppearance);
}

export function useUsageMixColors() {
  const { themeAppearance: scheme } = useAppearancePreferences();
  const dark = scheme === "dark";
  return {
    input: dark ? "#939393" : "#848484",
    cacheRead: dark ? "#646464" : "#c0c0c0",
    cacheWrite: dark ? "#b5b5b5" : "#6d6d6d",
    output: dark ? "#e6e6e6" : "#3c3c43",
    other: dark ? "#7a7a7a" : "#a3a3a3",
    standard: dark ? "#646464" : "#b8b8b8",
    fast: dark ? "#a3a3a3" : "#797979",
    ultrafast: dark ? "#e6e6e6" : "#3c3c43",
  };
}

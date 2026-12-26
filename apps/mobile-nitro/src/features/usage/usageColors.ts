import type { UsageProviderKind } from "@t3tools/contracts/usage";

import { useTheme } from "../../ui/theme.ts";

// Same values as apps/mobile's providerColors, so both apps chart alike.
export function useProviderColors(): Record<UsageProviderKind, string> {
  const dark = useTheme().appearance === "dark";
  return {
    claude: "#d97757",
    codex: dark ? "#e6e6e6" : "#3c3c43",
    grok: dark ? "#a1a1aa" : "#52525b",
    cursor: "#8b8b8b",
    opencode: "#5b9bbd",
    antigravity: "#8c7bd1",
    pi: "#4d9f8a",
    githubCopilot: "#be62bb",
    muse: "#0866ff",
    acpRegistry: "#ae7749",
  };
}

export function useUsageMixColors() {
  const dark = useTheme().appearance === "dark";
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

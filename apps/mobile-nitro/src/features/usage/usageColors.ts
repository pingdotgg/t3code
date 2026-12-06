import type { UsageProviderKind } from "@t3tools/contracts";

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
    codey: dark ? "#e8b95f" : "#bd892c",
    muse: "#0866ff",
  };
}

export function useUsageMixColors() {
  const dark = useTheme().appearance === "dark";
  return {
    input: dark ? "#737373" : "#848484",
    cacheRead: dark ? "#282828" : "#c0c0c0",
    cacheWrite: dark ? "#949494" : "#6d6d6d",
    output: dark ? "#e6e6e6" : "#3c3c43",
    other: dark ? "#494949" : "#a3a3a3",
    standard: dark ? "#313131" : "#b8b8b8",
    fast: dark ? "#838383" : "#797979",
    ultrafast: dark ? "#e6e6e6" : "#3c3c43",
  };
}

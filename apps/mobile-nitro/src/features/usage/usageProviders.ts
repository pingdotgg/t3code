import { PROVIDER_DISPLAY_NAMES } from "@t2code/contracts/model";
import { ProviderDriverKind } from "@t2code/contracts/providerInstance";
import type { UsageProviderKind } from "@t2code/contracts/usage";
import { PROVIDER_DISPLAY_NAMES, ProviderDriverKind, type UsageProviderKind } from "@t2code/contracts";

export const PROVIDER_ORDER: readonly UsageProviderKind[] = [
  "codex",
  "claude",
  "grok",
  "cursor",
  "opencode",
  "antigravity",
  "pi",
  "githubCopilot",
  "muse",
];

export function usageProviderKind(driver: string): UsageProviderKind | null {
  if (driver === "claudeAgent") return "claude";
  return PROVIDER_ORDER.find((kind) => kind === driver) ?? null;
}

export const PROVIDER_LABEL: Record<UsageProviderKind, string> = {
  claude: "Claude Code",
  codex: "Codex",
  grok: PROVIDER_DISPLAY_NAMES[ProviderDriverKind.make("grok")] ?? "Grok",
  cursor: PROVIDER_DISPLAY_NAMES[ProviderDriverKind.make("cursor")] ?? "Grok Build",
  opencode: "OpenCode",
  antigravity: "Antigravity",
  pi: "Pi",
  githubCopilot: "GitHub Copilot",
  muse: "Muse Code",
};

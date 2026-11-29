import type { ExecutionEnvironmentPlatformOs, ServerProvider } from "@t3tools/contracts";

interface InstallCommands {
  readonly posix: string;
  /** Unset when the vendor publishes no Windows install. */
  readonly windows?: string;
}

// Each vendor's own recommended installer. Native scripts need no Node/npm, and provider
// maintenance recognizes the binaries they install, so later updates work in place.
const INSTALL_COMMANDS: Readonly<Record<string, InstallCommands>> = {
  claudeAgent: {
    posix: "curl -fsSL https://claude.ai/install.sh | bash",
    windows: "irm https://claude.ai/install.ps1 | iex",
  },
  codex: {
    posix: "curl -fsSL https://chatgpt.com/codex/install.sh | sh",
    windows: "irm https://chatgpt.com/codex/install.ps1 | iex",
  },
  cursor: {
    posix: "curl https://cursor.com/install -fsS | bash",
    windows: "irm 'https://cursor.com/install?win32=true' | iex",
  },
  grok: {
    posix: "curl -fsSL https://x.ai/cli/install.sh | bash",
    windows: "irm https://x.ai/cli/install.ps1 | iex",
  },
  // `opencode.ai/install` still serves 1.x. OpenCode ships no Windows script for 2.x.
  opencode: {
    posix: "curl -fsSL https://opencode.ai/v2/install | bash",
    windows: "npm install -g @opencode/cli",
  },
  antigravity: {
    posix: "curl -fsSL https://antigravity.google/cli/install.sh | bash",
    windows: "irm https://antigravity.google/cli/install.ps1 | iex",
  },
  kiro: {
    posix: "curl -fsSL https://cli.kiro.dev/install | bash",
    windows: "irm 'https://cli.kiro.dev/install.ps1' | iex",
  },
  pi: {
    posix: "curl -fsSL https://pi.dev/install.sh | sh",
    windows: "irm https://pi.dev/install.ps1 | iex",
  },
  muse: {
    posix: "curl -fsSL https://dev.meta.ai/install.sh | bash",
    windows: "irm https://dev.meta.ai/install.ps1 | iex",
  },
  fx: {
    posix: "curl -fsSL https://fx.sh/setup.sh | bash",
  },
};

/**
 * The command that installs a provider's missing CLI on an environment. Null once it is installed,
 * when T3 installs it in-app instead, or when the vendor publishes no installer for that OS.
 */
export function resolveProviderInstallCommand(
  provider: Pick<
    ServerProvider,
    "availability" | "driver" | "enabled" | "installed" | "setup" | "status"
  >,
  platform: ExecutionEnvironmentPlatformOs | null | undefined,
): string | null {
  // Disabled, unavailable and not-yet-checked snapshots report installed: false without having
  // looked; a check that found no CLI always reports an error.
  if (!provider.enabled || provider.status !== "error") return null;
  if (provider.availability === "unavailable") return null;
  if (provider.installed || provider.setup?.canInstall) return null;
  // Driver kinds come from the server, so names like "constructor" must not hit Object.prototype.
  if (!Object.hasOwn(INSTALL_COMMANDS, provider.driver)) return null;
  const commands = INSTALL_COMMANDS[provider.driver]!;
  if (!platform || platform === "unknown") return null;
  return platform === "windows" ? (commands.windows ?? null) : commands.posix;
}

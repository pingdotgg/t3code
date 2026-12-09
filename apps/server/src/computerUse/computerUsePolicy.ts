import type { ComputerUseAllowedApp } from "@t3tools/contracts";

/** Apps that hold secrets or the Mac's own security switches. No setting or approval unlocks them. */
const DENIED_BUNDLE_IDS = new Set(
  [
    "com.apple.keychainaccess",
    "com.apple.Passwords",
    // Privacy & Security cannot be told apart from other panes in every language, so all of it.
    "com.apple.systempreferences",
    "com.apple.SecurityAgent",
    "com.1password.1password",
    "com.agilebits.onepassword7",
    "com.agilebits.onepassword-osx",
    "com.agilebits.onepassword4",
    "com.bitwarden.desktop",
    "com.8bit.bitwarden",
    "org.keepassxc.keepassxc",
    "com.dashlane.dashlanephonefinal",
    "com.lastpass.LastPass",
    "in.sinew.Enpass-Desktop",
    "com.callpod.keepermac.lite",
    "com.nordsec.nordpass",
  ].map((id) => id.toLowerCase()),
);

/** T3 Code itself in every channel and dev build: an agent must never drive its own approvals. */
const OWN_BUNDLE_PREFIX = "com.t3tools.t3code";

/** Terminals run anything, so they stay off unless the user allows them in Settings. */
const TERMINAL_BUNDLE_IDS = new Set(
  [
    "com.apple.Terminal",
    "com.googlecode.iterm2",
    "com.mitchellh.ghostty",
    "dev.warp.Warp-Stable",
    "dev.warp.Warp-Preview",
    "net.kovidgoyal.kitty",
    "org.alacritty",
    "com.github.wez.wezterm",
    "co.zeit.hyper",
    "dev.commandline.waveterm",
    "com.raphaelamorim.rio",
    // These run shell commands too (Run Shell Script, do shell script).
    "com.apple.ScriptEditor2",
    "com.apple.Automator",
    "com.apple.shortcuts",
  ].map((id) => id.toLowerCase()),
);

export interface ComputerUseAppIdentity {
  readonly name: string;
  readonly bundleId: string | null;
  readonly pid?: number | null;
}

export type ComputerUseVerdict = "denied" | "terminal" | "allowed" | "ask";

export const computerUseVerdict = (
  app: ComputerUseAppIdentity,
  settings: {
    readonly computerUseAllowedApps: ReadonlyArray<ComputerUseAllowedApp>;
    readonly computerUseAllowTerminals: boolean;
  },
  /** The running T3 Code's own processes, which a dev build may not name by bundle id. */
  ownPids: ReadonlySet<number> = new Set(),
): ComputerUseVerdict => {
  if (app.pid != null && ownPids.has(app.pid)) return "denied";
  const bundleId = app.bundleId?.toLowerCase();
  if (bundleId === undefined) {
    return /^t3 code\b/i.test(app.name.trim()) ? "denied" : "ask";
  }
  if (DENIED_BUNDLE_IDS.has(bundleId) || bundleId.startsWith(OWN_BUNDLE_PREFIX)) return "denied";
  if (TERMINAL_BUNDLE_IDS.has(bundleId) && !settings.computerUseAllowTerminals) return "terminal";
  return settings.computerUseAllowedApps.some(
    (allowed) => allowed.bundleId.toLowerCase() === bundleId,
  )
    ? "allowed"
    : "ask";
};

/** What a session grant is keyed by; apps without a bundle id are remembered by name. */
export const computerUseAppKey = (app: ComputerUseAppIdentity) =>
  (app.bundleId ?? `name:${app.name}`).toLowerCase();

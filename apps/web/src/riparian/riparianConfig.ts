export type RiparianAuthMode = "clerk" | "riparian";

export interface RiparianRuntimeConfig {
  readonly authMode: RiparianAuthMode;
  readonly authBaseUrl: string;
  readonly relayUrl: string;
  readonly installBaseUrl?: string | undefined;
  readonly desktopDownloadUrl?: string | undefined;
}

export const RIPARIAN_CONFIG_STORAGE_KEY = "riparian:config";

declare global {
  interface Window {
    __RIPARIAN_CONFIG__?: Partial<RiparianRuntimeConfig> | undefined;
  }
}

function normalizeString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function stripTrailingSlashes(value: string): string {
  return value.replace(/\/+$/u, "");
}

function parseAuthMode(value: unknown): RiparianAuthMode | null {
  const normalized = normalizeString(value).toLowerCase();
  if (normalized === "riparian") return "riparian";
  if (normalized === "clerk" || normalized === "cloud") return "clerk";
  return null;
}

function readWindowConfig(): Partial<RiparianRuntimeConfig> | null {
  if (typeof window === "undefined") return null;
  const raw = window.__RIPARIAN_CONFIG__;
  return raw && typeof raw === "object" ? raw : null;
}

function readStoredConfig(): Partial<RiparianRuntimeConfig> | null {
  if (typeof window === "undefined") return null;
  try {
    const raw = window.localStorage?.getItem(RIPARIAN_CONFIG_STORAGE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Partial<RiparianRuntimeConfig>)
      : null;
  } catch {
    return null;
  }
}

export function resolveRiparianConfig(): RiparianRuntimeConfig {
  const windowConfig = readWindowConfig();
  const storedConfig = readStoredConfig();
  const env = import.meta.env as Record<string, string | undefined>;

  const authMode =
    parseAuthMode(windowConfig?.authMode) ??
    parseAuthMode(storedConfig?.authMode) ??
    parseAuthMode(env.VITE_RIPARIAN_AUTH_MODE) ??
    "clerk";

  const authBaseUrl = stripTrailingSlashes(
    normalizeString(windowConfig?.authBaseUrl) ||
      normalizeString(storedConfig?.authBaseUrl) ||
      normalizeString(env.VITE_RIPARIAN_AUTH_BASE_URL),
  );

  const relayUrl = stripTrailingSlashes(
    normalizeString(windowConfig?.relayUrl) ||
      normalizeString(storedConfig?.relayUrl) ||
      normalizeString(env.VITE_T3CODE_RELAY_URL),
  );

  return {
    authMode,
    authBaseUrl,
    relayUrl,
  };
}

export function isRiparianOnPremMode(): boolean {
  return resolveRiparianConfig().authMode === "riparian";
}

export interface RiparianInstallCommands {
  readonly unixInstall: string;
  readonly windowsInstall: string;
  readonly command: string;
}

function resolveInstallBaseUrl(cfg: RiparianRuntimeConfig): string {
  const windowConfig = readWindowConfig();
  const storedConfig = readStoredConfig();
  const env = import.meta.env as Record<string, string | undefined>;
  const explicit = stripTrailingSlashes(
    normalizeString(windowConfig?.installBaseUrl) ||
      normalizeString(storedConfig?.installBaseUrl) ||
      normalizeString(env.VITE_RIPARIAN_INSTALL_BASE_URL),
  );
  if (explicit) return explicit;
  return cfg.authMode === "riparian" ? cfg.authBaseUrl : "";
}

export function resolveRiparianInstallCommands(baseCommand: string): RiparianInstallCommands {
  const cfg = resolveRiparianConfig();
  const installBaseUrl = resolveInstallBaseUrl(cfg);

  let command = baseCommand;
  if (baseCommand.trim() === "t3 connect" && cfg.relayUrl) {
    if (cfg.authMode === "riparian") {
      command = `T3CODE_RELAY_URL=${cfg.relayUrl} T3CODE_SELF_HOSTED_RELAY=1 t3 connect`;
    } else if (cfg.relayUrl !== "https://relay.t3.codes") {
      command = `T3CODE_RELAY_URL=${cfg.relayUrl} t3 connect`;
    }
  }

  if (!installBaseUrl) {
    return {
      unixInstall: "curl -fsSL https://t3.codes/install.sh | sh",
      windowsInstall: "irm https://t3.codes/install.ps1 | iex",
      command,
    };
  }
  return {
    unixInstall: `curl -fsSL ${installBaseUrl}/releases/t3code/install.sh | sh`,
    windowsInstall: `irm ${installBaseUrl}/releases/t3code/install.ps1 | iex`,
    command,
  };
}

export function resolveRiparianDesktopDownloadUrl(): string {
  const windowConfig = readWindowConfig();
  const storedConfig = readStoredConfig();
  const env = import.meta.env as Record<string, string | undefined>;
  const explicit =
    normalizeString(windowConfig?.desktopDownloadUrl) ||
    normalizeString(storedConfig?.desktopDownloadUrl) ||
    normalizeString(env.VITE_RIPARIAN_DESKTOP_DOWNLOAD_URL);
  if (explicit) return explicit;

  const cfg = resolveRiparianConfig();
  const installBaseUrl = resolveInstallBaseUrl(cfg);
  if (installBaseUrl) {
    return `${installBaseUrl}/`;
  }
  return "https://t3.codes/download";
}

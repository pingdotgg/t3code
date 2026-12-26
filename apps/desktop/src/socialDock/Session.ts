import { session } from "electron";

export const SOCIAL_DOCK_PARTITION = "persist:social-dock";

const exactHosts = new Set([
  "youtu.be",
  "fb.com",
  "accounts.google.com",
  "appleid.apple.com",
  "login.live.com",
]);
const socialDomains = [
  "tiktok.com",
  "instagram.com",
  "x.com",
  "twitter.com",
  "youtube.com",
  "facebook.com",
];
const subdomainSuffixes = [
  ...socialDomains,
  "tiktokcdn.com",
  "cdninstagram.com",
  "fbcdn.net",
  "twimg.com",
  "ytimg.com",
  "googlevideo.com",
  "gstatic.com",
  "googleapis.com",
].map((domain) => `.${domain}`);

export function isAllowedSocialDockNavigationUrl(rawUrl: string): boolean {
  try {
    const { protocol, hostname, username, password, port } = new URL(rawUrl);
    if (protocol !== "https:" || username || password || port) return false;
    return (
      exactHosts.has(hostname) ||
      socialDomains.includes(hostname) ||
      subdomainSuffixes.some((suffix) => hostname.endsWith(suffix))
    );
  } catch {
    return false;
  }
}

let dockSession: Electron.Session | undefined;

export function ensureSocialDockSession(): Electron.Session {
  if (dockSession) return dockSession;
  const isolated = session.fromPartition(SOCIAL_DOCK_PARTITION);
  const major = process.versions.chrome?.split(".")[0] ?? "131";
  isolated.setUserAgent(
    `Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Mobile Safari/537.36`,
  );
  isolated.setPermissionCheckHandler(() => false);
  isolated.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  isolated.setDevicePermissionHandler(() => false);
  dockSession = isolated;
  return isolated;
}

export function isSocialDockSession(candidate: Electron.Session): boolean {
  return candidate === dockSession;
}

export async function clearSocialDockStorageData(): Promise<void> {
  const isolated = session.fromPartition(SOCIAL_DOCK_PARTITION);
  await Promise.all([isolated.clearStorageData(), isolated.clearCache()]);
}

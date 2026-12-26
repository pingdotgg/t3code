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
const subdomainSuffixes = socialDomains.map((domain) => `.${domain}`);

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
const activeGuests = new Set<Electron.WebContents>();
let clearing: Promise<void> | undefined;

const oauthPopupHosts = new Set(["accounts.google.com", "appleid.apple.com", "login.live.com"]);
const HIDE_SCROLLBAR_CSS = `
  ::-webkit-scrollbar { display: none !important; width: 0 !important; height: 0 !important; }
  html, body { scrollbar-width: none !important; }
`;

function buildChromeUserAgent(): string {
  const major = process.versions.chrome?.split(".")[0] ?? "131";
  if (process.platform === "darwin") {
    return `Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
  }
  if (process.platform === "linux") {
    return `Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
  }
  return `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36`;
}

function isOAuthPopupUrl(rawUrl: string): boolean {
  if (!isAllowedSocialDockNavigationUrl(rawUrl)) return false;
  try {
    return oauthPopupHosts.has(new URL(rawUrl).hostname);
  } catch {
    return false;
  }
}

export function ensureSocialDockSession(): Electron.Session {
  if (dockSession) return dockSession;
  const isolated = session.fromPartition(SOCIAL_DOCK_PARTITION);
  const major = process.versions.chrome?.split(".")[0] ?? "131";
  isolated.setUserAgent(buildChromeUserAgent());
  isolated.webRequest.onBeforeSendHeaders((details, callback) => {
    const headers = { ...details.requestHeaders };
    if ("sec-ch-ua" in headers || "Sec-CH-UA" in headers) {
      const cleanBrand = `"Chromium";v="${major}", "Google Chrome";v="${major}", "Not_A Brand";v="24"`;
      headers["sec-ch-ua"] = cleanBrand;
      delete headers["Sec-CH-UA"];
    }
    callback({ requestHeaders: headers });
  });
  isolated.setPermissionCheckHandler(() => false);
  isolated.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  isolated.setDevicePermissionHandler(() => false);
  dockSession = isolated;
  return isolated;
}

export function isSocialDockSession(candidate: Electron.Session): boolean {
  return dockSession !== undefined && candidate === dockSession;
}

export function isClearingSocialDockSession(): boolean {
  return clearing !== undefined;
}

export function attachSocialDockGuest(contents: Electron.WebContents): void {
  if (contents.isDestroyed() || activeGuests.has(contents)) return;
  if (isClearingSocialDockSession()) {
    // The attachment may have passed will-attach-webview just before logout.
    contents.close({ waitForBeforeUnload: false });
    return;
  }
  activeGuests.add(contents);
  contents.once("destroyed", () => activeGuests.delete(contents));
  contents.on("dom-ready", () => {
    if (!contents.isDestroyed()) {
      void contents.insertCSS(HIDE_SCROLLBAR_CSS).catch(() => {});
    }
  });
  contents.on("will-navigate", (event) => {
    if (!isAllowedSocialDockNavigationUrl(event.url)) event.preventDefault();
  });
  contents.on("will-redirect", (event) => {
    if (event.isMainFrame && !isAllowedSocialDockNavigationUrl(event.url)) event.preventDefault();
  });
  contents.setWindowOpenHandler(({ url }) => {
    if (isClearingSocialDockSession()) {
      return { action: "deny" };
    }
    if (isOAuthPopupUrl(url)) {
      return {
        action: "allow",
        overrideBrowserWindowOptions: {
          width: 460,
          height: 640,
          autoHideMenuBar: true,
          webPreferences: {
            session: ensureSocialDockSession(),
            sandbox: true,
            contextIsolation: true,
            nodeIntegration: false,
            nodeIntegrationInSubFrames: false,
            nodeIntegrationInWorker: false,
            webviewTag: false,
            webSecurity: true,
            allowRunningInsecureContent: false,
          },
        },
      };
    }
    if (isAllowedSocialDockNavigationUrl(url)) {
      void contents.loadURL(url).catch(() => {});
    }
    return { action: "deny" };
  });
}

function closeGuest(contents: Electron.WebContents): Promise<void> {
  return new Promise((resolve) => {
    if (contents.isDestroyed()) {
      resolve();
      return;
    }
    contents.once("destroyed", resolve);
    contents.stop();
    contents.setAudioMuted(true);
    contents.close({ waitForBeforeUnload: false });
  });
}

export function clearSocialDockStorageData(): Promise<void> {
  clearing ??= Promise.resolve()
    .then(async () => {
      const isolated = ensureSocialDockSession();
      await Promise.all(Array.from(activeGuests, closeGuest));
      const wipes = [isolated.clearStorageData(), isolated.clearCache(), isolated.clearAuthCache()];
      try {
        await Promise.all(wipes);
      } catch (error) {
        // Keep new guests out until even the slower operations have finished.
        await Promise.allSettled(wipes);
        throw error;
      }
    })
    .finally(() => {
      clearing = undefined;
    });
  return clearing;
}

import { EventEmitter } from "node:events";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";

import {
  attachSocialDockGuest,
  clearSocialDockStorageData,
  isAllowedSocialDockNavigationUrl,
  isClearingSocialDockSession,
  isSocialDockSession,
} from "./Session.ts";

const isolated = vi.hoisted(() => ({
  setUserAgent: vi.fn(),
  setPermissionCheckHandler: vi.fn(),
  setPermissionRequestHandler: vi.fn(),
  setDevicePermissionHandler: vi.fn(),
  clearStorageData: vi.fn(async () => {}),
  clearCache: vi.fn(async () => {}),
  clearAuthCache: vi.fn(async () => {}),
}));

vi.mock("electron", () => ({ session: { fromPartition: () => isolated } }));

describe("isAllowedSocialDockNavigationUrl", () => {
  it.each([
    "https://tiktok.com/",
    "https://www.tiktok.com/@creator",
    "https://instagram.com/",
    "https://www.instagram.com/p/example/",
    "https://x.com/",
    "https://twitter.com/",
    "https://www.youtube.com/shorts/video-id",
    "https://youtube.com/",
    "https://facebook.com/",
    "https://www.facebook.com/profile.php",
    "https://accounts.google.com/",
    "https://appleid.apple.com/",
    "https://login.live.com/",
  ])("allows %s", (url) => {
    expect(isAllowedSocialDockNavigationUrl(url)).toBe(true);
  });

  it.each([
    "http://tiktok.com/",
    "file:///tmp/page.html",
    "javascript:alert(1)",
    "data:text/html,hello",
    "",
    "not a URL",
    "https://tiktok.com.evil.com/",
    "https://evil-tiktok.com/",
    "https://user:pass@instagram.com/",
    "https://x.com:8443/",
    "https://subdomain.accounts.google.com/",
    "https://example.com/",
  ])("rejects %s", (url) => {
    expect(isAllowedSocialDockNavigationUrl(url)).toBe(false);
  });
});

function makeGuest() {
  const closing = Promise.withResolvers<void>();
  const guest = Object.assign(new EventEmitter(), {
    session: isolated,
    isDestroyed: () => false,
    stop: vi.fn(),
    setAudioMuted: vi.fn(),
    close: vi.fn(() => closing.resolve()),
    loadURL: vi.fn(async (_url: string) => {}),
    setWindowOpenHandler: vi.fn<(handler: (details: { url: string }) => unknown) => void>(),
  });
  attachSocialDockGuest(guest as unknown as Electron.WebContents);
  return { guest, closing: closing.promise };
}

describe("Side Dock guests", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("initializes the isolated session even when logout is the first operation", async () => {
    await clearSocialDockStorageData();
    expect(isSocialDockSession(isolated as unknown as Electron.Session)).toBe(true);
  });

  it("restricts main-frame navigation and redirects and never opens a new window", () => {
    const { guest } = makeGuest();
    const allowed = "https://accounts.google.com/";
    const denied = "https://example.com/";
    const preventDefault = vi.fn();
    guest.emit("will-navigate", { url: allowed, preventDefault });
    guest.emit("will-redirect", { url: denied, isMainFrame: false, preventDefault });
    expect(preventDefault).not.toHaveBeenCalled();
    guest.emit("will-navigate", { url: denied, preventDefault });
    guest.emit("will-redirect", { url: denied, isMainFrame: true, preventDefault });
    expect(preventDefault).toHaveBeenCalledTimes(2);

    const open = guest.setWindowOpenHandler.mock.calls[0]![0];
    expect(open({ url: denied })).toEqual({ action: "deny" });
    expect(guest.loadURL).not.toHaveBeenCalled();
    expect(open({ url: allowed })).toEqual({ action: "deny" });
    expect(guest.loadURL).toHaveBeenCalledWith(allowed);
    guest.emit("destroyed");
  });

  it("waits for every live guest to exit before wiping storage, cache and HTTP auth once", async () => {
    const removed = makeGuest();
    removed.guest.emit("destroyed");
    const first = makeGuest();
    const second = makeGuest();
    const wipe = clearSocialDockStorageData();
    const concurrent = clearSocialDockStorageData();
    await Promise.all([first.closing, second.closing]);
    expect(removed.guest.close).not.toHaveBeenCalled();
    first.guest.emit("destroyed");
    expect(isolated.clearStorageData).not.toHaveBeenCalled();
    expect(isolated.clearCache).not.toHaveBeenCalled();
    expect(isolated.clearAuthCache).not.toHaveBeenCalled();
    second.guest.emit("destroyed");
    await Promise.all([wipe, concurrent]);
    expect(isolated.clearStorageData).toHaveBeenCalledTimes(1);
    expect(isolated.clearCache).toHaveBeenCalledTimes(1);
    expect(isolated.clearAuthCache).toHaveBeenCalledTimes(1);
    expect(isClearingSocialDockSession()).toBe(false);
  });

  it("blocks attachment until a failed wipe settles and allows a retry", async () => {
    const started = Promise.withResolvers<void>();
    const done = Promise.withResolvers<void>();
    isolated.clearStorageData.mockRejectedValueOnce(new Error("storage failed"));
    isolated.clearCache.mockImplementationOnce(() => {
      started.resolve();
      return done.promise;
    });
    const wipe = clearSocialDockStorageData();
    await started.promise;
    expect(isClearingSocialDockSession()).toBe(true);
    const { guest } = makeGuest();
    expect(guest.close).toHaveBeenCalledOnce();
    done.resolve();
    await expect(wipe).rejects.toThrow("storage failed");
    expect(isClearingSocialDockSession()).toBe(false);
    await clearSocialDockStorageData();
    expect(isolated.clearStorageData).toHaveBeenCalledTimes(2);
  });
});

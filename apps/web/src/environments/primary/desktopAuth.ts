// The desktop main process caches the token, refreshes it before expiry and deduplicates
// refreshes, so the renderer asks it every time instead of keeping a copy that could go stale.
export function readDesktopPrimaryBearerToken(): Promise<string | null> {
  const bridge = typeof window === "undefined" ? undefined : window.desktopBridge;
  return bridge ? bridge.getLocalEnvironmentBearerToken() : Promise.resolve(null);
}

export function refreshDesktopPrimaryBearerToken(rejectedToken: string): Promise<string | null> {
  const bridge = typeof window === "undefined" ? undefined : window.desktopBridge;
  return bridge ? bridge.getLocalEnvironmentBearerToken({ rejectedToken }) : Promise.resolve(null);
}

// The desktop main process caches the token and replaces it before it expires, so ask every time.
export async function readDesktopPrimaryBearerToken(): Promise<string | null> {
  const bridge = typeof window === "undefined" ? undefined : window.desktopBridge;
  return bridge ? bridge.getLocalEnvironmentBearerToken() : null;
}

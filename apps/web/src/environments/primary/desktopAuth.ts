// The desktop main process caches the token and replaces it before it expires, so ask every time.
export async function readDesktopPrimaryBearerToken(): Promise<string | null> {
  const bridge = typeof window === "undefined" ? undefined : window.desktopBridge;
  return bridge ? bridge.getLocalEnvironmentBearerToken() : null;
}

/** Returns the token already in use when another caller has replaced the rejected one. */
export async function replaceDesktopPrimaryBearerToken(
  rejectedToken: string,
): Promise<string | null> {
  const bridge = typeof window === "undefined" ? undefined : window.desktopBridge;
  return bridge ? bridge.getLocalEnvironmentBearerToken(rejectedToken) : null;
}

// Linux desktops older than the setting lack the bridge method, so the row and its search entry hide.
export function getSystemTitleBarSetter() {
  if (typeof window === "undefined") return undefined;
  const bridge = window.desktopBridge;
  return bridge?.getClientPlatform() === "linux" ? bridge.setSystemTitleBar : undefined;
}

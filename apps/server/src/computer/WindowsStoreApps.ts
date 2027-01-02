import type { ComputerWindow } from "@t3tools/contracts/computer";
import type { CuaApplication } from "@t3tools/contracts/cua";

/**
 * Windows Settings and most Store apps show their windows through one shared process, and the
 * driver names only that process. Windows ends such a window's title with the app's name, in the
 * user's language, and the driver's app list pairs that name with the app's package.
 */
const FRAME_HOST = /^application\s*frame\s*host(?:\.exe)?$/i;
const STORE_APP_LAUNCH_PATH = /^shell:appsfolder\\/i;
const SETTINGS_PACKAGE = /^windows\.immersivecontrolpanel_/i;

export const STORE_APP_UNVERIFIED =
  "T3 Code has not checked which Store app this window belongs to. Act on its window directly.";
export const STORE_APP_UNKNOWN =
  'T3 Code could not tell which Store app this window belongs to, so it stays protected: it could be Windows Settings. Call computer_app with action:"list", then try again.';
export const WINDOWS_SETTINGS_DENIED =
  "Windows Settings is always protected. Ask the user to change this setting.";

/** Package IDs by lower-case app name. Several packages can share a name. */
export type StoreApps = ReadonlyMap<string, { readonly name: string; readonly ids: Set<string> }>;

export const storeAppsOf = (apps: ReadonlyArray<CuaApplication>): StoreApps => {
  const byName = new Map<string, { readonly name: string; readonly ids: Set<string> }>();
  for (const { name, bundleId, launchPath } of apps) {
    if (bundleId === undefined || !STORE_APP_LAUNCH_PATH.test(launchPath ?? "")) continue;
    const key = name.trim().toLowerCase();
    const entry = byName.get(key) ?? { name, ids: new Set<string>() };
    entry.ids.add(bundleId);
    byName.set(key, entry);
  }
  return byName;
};

/** The driver leaves Store apps out of its list when Windows is slow to answer. */
export const knowsSettings = (storeApps: StoreApps): boolean =>
  [...storeApps.values()].some(({ ids }) => [...ids].some((id) => SETTINGS_PACKAGE.test(id)));

/** Whether this is a Store app's window whose app is not known. */
export const isUnknownStoreWindow = (win: Pick<ComputerWindow, "appName" | "bundleId">): boolean =>
  win.bundleId === undefined && FRAME_HOST.test(win.appName);

/** Names the app behind a Store app's window, or returns the window as it is. */
export const withStoreApp = (win: ComputerWindow, storeApps: StoreApps): ComputerWindow => {
  if (!isUnknownStoreWindow(win)) return win;
  const title = win.title.trim().toLowerCase();
  let match: { readonly name: string; readonly ids: Set<string> } | undefined;
  for (const [name, app] of storeApps) {
    if (title !== name && !title.endsWith(` - ${name}`)) continue;
    if (match === undefined || name.length > match.name.length) match = app;
  }
  if (match === undefined) return win;
  const ids = [...match.ids];
  const bundleId = ids.find((id) => SETTINGS_PACKAGE.test(id)) ?? (ids.length === 1 ? ids[0] : "");
  return bundleId ? { ...win, appName: match.name, bundleId } : win;
};

/** Reads an unknown Store app's window for the control IDs that only Settings uses. */
export const storeWindowArgs = (win: ComputerWindow) => ({
  pid: win.pid,
  window_id: Number(win.windowId),
  query: "SystemSettings_",
  include_screenshot: false,
});

export const storeWindowDenyReason = (structuredJson: string | undefined): string | null => {
  if (structuredJson === undefined) return STORE_APP_UNKNOWN;
  return /\[id=SystemSettings_|"automation_id"\s*:\s*"SystemSettings_/.test(structuredJson)
    ? WINDOWS_SETTINGS_DENIED
    : null;
};

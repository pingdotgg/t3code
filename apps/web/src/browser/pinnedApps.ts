import type { BrowserPinnedApp, ClientSettings } from "@t3tools/contracts/settings";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  INCOGNITO_BROWSER_PROFILE_ID,
  resolveBrowserProfiles,
} from "@t3tools/contracts/browserProfile";

export function pinAddress(raw: string) {
  const value = raw.trim();
  if (!value || /[\s\\]/.test(value)) return null;
  const url = URL.parse(value.includes("://") ? value : "https://" + value);
  if (
    !url ||
    url.protocol !== "https:" ||
    url.username ||
    url.password ||
    url.href.length > 2048 ||
    (!url.hostname.includes(".") && url.hostname !== "localhost" && !url.hostname.startsWith("["))
  )
    return null;
  url.search = "";
  url.hash = "";
  return url;
}

const samePin = (a: BrowserPinnedApp, b: BrowserPinnedApp) =>
  a.environmentId === b.environmentId && a.profileId === b.profileId && a.url === b.url;

export function visiblePins(
  apps: readonly BrowserPinnedApp[],
  environmentId: EnvironmentId,
  profileId: string,
) {
  return apps.filter(
    (app) =>
      app.environmentId === environmentId &&
      app.profileId === profileId &&
      profileId !== INCOGNITO_BROWSER_PROFILE_ID &&
      pinAddress(app.url)?.href === app.url,
  );
}

export function changePin(current: ClientSettings, app: BrowserPinnedApp, pin: boolean) {
  const rest = current.browserPinnedApps.filter((item) => !samePin(item, app));
  if (
    pin &&
    (pinAddress(app.url)?.href !== app.url ||
      !app.name.trim() ||
      app.name.length > 64 ||
      !resolveBrowserProfiles(current.browserProfiles).some(
        (profile) => profile.id === app.profileId && profile.kind === "persistent",
      ))
  )
    throw new Error("Invalid browser app");
  return { ...current, browserPinnedApps: pin ? [app, ...rest] : rest };
}

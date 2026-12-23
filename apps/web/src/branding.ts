import type { DesktopAppBranding } from "@t3tools/contracts/ipc";
import { desktopFork, desktopProductName } from "@t3tools/shared/desktopDistribution";
import {
  formatAppDisplayName,
  resolveHostedAppChannelLabel,
  resolveWebAppStageLabel,
} from "./branding.logic";

function readInjectedDesktopAppBranding(): DesktopAppBranding | null {
  if (typeof window === "undefined") {
    return null;
  }

  return window.desktopBridge?.getAppBranding?.() ?? null;
}

const injectedDesktopAppBranding = readInjectedDesktopAppBranding();
const hostedAppChannel = import.meta.env.VITE_HOSTED_APP_CHANNEL?.trim().toLowerCase();

export const HOSTED_APP_CHANNEL =
  hostedAppChannel === "latest" || hostedAppChannel === "nightly" ? hostedAppChannel : null;
export const HOSTED_APP_CHANNEL_LABEL = resolveHostedAppChannelLabel(HOSTED_APP_CHANNEL);
export const APP_BASE_NAME = injectedDesktopAppBranding?.baseName ?? desktopProductName;
export const APP_WORDMARK_LABEL = desktopFork?.name ?? "Code";
export const APP_STAGE_LABEL =
  injectedDesktopAppBranding?.stageLabel ??
  (desktopFork
    ? "Latest"
    : resolveWebAppStageLabel({
        hostedAppChannel: HOSTED_APP_CHANNEL,
        development: import.meta.env.DEV,
      }));
export const APP_DISPLAY_NAME =
  injectedDesktopAppBranding?.displayName ??
  formatAppDisplayName({ baseName: APP_BASE_NAME, stageLabel: APP_STAGE_LABEL });
export const APP_VERSION = import.meta.env.APP_VERSION || "0.0.0";
const upstreamDesktopDownload = "https://t3.codes/download";
export const DESKTOP_DOWNLOAD_URL = desktopFork
  ? `${desktopFork.repositoryUrl}/releases/latest`
  : upstreamDesktopDownload;
export const NIGHTLY_DESKTOP_DOWNLOAD_URL = desktopFork
  ? undefined
  : `${upstreamDesktopDownload}?channel=nightly`;
// Redirects to the App Store or Google Play to match the phone that opens it.
export const MOBILE_APP_URL = "https://t3.codes/mobile";

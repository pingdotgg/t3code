import { MOBILE_IDENTITY } from "@t3tools/shared/installIdentity";
import type { DesktopAppBranding } from "@t3tools/contracts/ipc";
import {
  formatAppDisplayName,
  resolveHostedAppChannelLabel,
  resolveWebAppStageLabel,
} from "./branding.logic";

function readInjectedDesktopAppBranding(): DesktopAppBranding | null {
  if (typeof window === "undefined") {
    return null;
  }

  return window.desktopBridge?.getAppBranding() ?? null;
}

const injectedDesktopAppBranding = readInjectedDesktopAppBranding();
const hostedAppChannel = import.meta.env.VITE_HOSTED_APP_CHANNEL?.trim().toLowerCase();

export const HOSTED_APP_CHANNEL =
  hostedAppChannel === "latest" || hostedAppChannel === "nightly" ? hostedAppChannel : null;
export const HOSTED_APP_CHANNEL_LABEL = resolveHostedAppChannelLabel(HOSTED_APP_CHANNEL);
export const APP_BASE_NAME = injectedDesktopAppBranding?.baseName ?? "T3 Code";
export const APP_STAGE_LABEL =
  injectedDesktopAppBranding?.stageLabel ??
  resolveWebAppStageLabel({
    hostedAppChannel: HOSTED_APP_CHANNEL,
    development: import.meta.env.DEV,
  });
export const APP_DISPLAY_NAME =
  injectedDesktopAppBranding?.displayName ??
  formatAppDisplayName({ baseName: APP_BASE_NAME, stageLabel: APP_STAGE_LABEL });
export const APP_VERSION = import.meta.env.APP_VERSION || "0.0.0";
export const DESKTOP_DOWNLOAD_URL = "https://t3.codes/download";
const inviteCode = (import.meta.env.VITE_HUB_TESTFLIGHT_CODE ?? "16GUxcJw").trim();
export const TESTFLIGHT_URL =
  inviteCode && /^[a-zA-Z0-9]+$/.test(inviteCode)
    ? `https://testflight.apple.com/join/${inviteCode}`
    : null;
export const PLAY_INTERNAL = import.meta.env.VITE_HUB_GOOGLE_PLAY !== "true";
export const GOOGLE_PLAY_URL = PLAY_INTERNAL
  ? "https://play.google.com/apps/internaltest/4701494586717469333"
  : `https://play.google.com/store/apps/details?id=${MOBILE_IDENTITY.appId}`;

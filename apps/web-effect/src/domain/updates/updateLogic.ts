import { formatRelativeTimeLabel } from "@t3tools/client-runtime/relative-time";
import { desktopTrackMismatchText } from "@t3tools/client-runtime/state/server";
import type { DesktopUpdateChannel, DesktopUpdateState } from "@t3tools/contracts/ipc";
import { desktopUpdateChannelOf } from "@t3tools/shared/cliRelease";
import { msg } from "gt-i18n";
import type { M } from "gt-i18n";

// Port of apps/web/src/components/desktopUpdate.logic.ts, without the hosted-app and
// update-everything (servers and providers) parts.

export type DesktopUpdateButtonAction = "download" | "install" | "none";

// apps/web reads T3CODE_DESKTOP_UPDATE_REPOSITORY at build time; this app ships the default.
const RELEASES_URL = "https://github.com/pingdotgg/t3code/releases";

/** The download RPC can beat the updater's downloadedVersion event; fall back to the requested version. */
export function downloadedVersionOf(state: DesktopUpdateState): string | null {
  return state.downloadedVersion ?? state.availableVersion;
}

export function releaseUrlOf(version: string | null): string | null {
  const normalized = version?.trim();
  return normalized ? `${RELEASES_URL}/tag/v${encodeURIComponent(normalized)}` : null;
}

export const RELEASE_HISTORY_URL = RELEASES_URL;

export function resolveUpdateAction(state: DesktopUpdateState): DesktopUpdateButtonAction {
  if (
    state.downloadedVersion &&
    (state.status === "downloaded" ||
      (state.status === "error" &&
        (state.errorContext === null || state.errorContext === "install")))
  ) {
    return "install";
  }
  if (state.status === "available") return "download";
  if (state.status === "error" && state.errorContext === "download" && state.availableVersion) {
    return "download";
  }
  return "none";
}

export function showsArm64IntelWarning(state: DesktopUpdateState | null): boolean {
  return state?.hostArch === "arm64" && state.appArch === "x64";
}

export function arm64IntelWarningText(state: DesktopUpdateState, m: M): string {
  const action = resolveUpdateAction(state);
  if (action === "download") {
    return m(
      msg(
        "This Mac has Apple Silicon, but T3 Code is still running the Intel build under Rosetta. Download the available update to switch to the native Apple Silicon build.",
      ),
    );
  }
  if (action === "install") {
    return m(
      msg(
        "This Mac has Apple Silicon, but T3 Code is still running the Intel build under Rosetta. Restart to install the downloaded Apple Silicon build.",
      ),
    );
  }
  return m(
    msg(
      "This Mac has Apple Silicon, but T3 Code is still running the Intel build under Rosetta. The next app update will replace it with the native Apple Silicon build.",
    ),
  );
}

export function channelLabel(channel: DesktopUpdateChannel, m: M): string {
  return channel === "nightly"
    ? m(msg({ context: "release track" })`Nightly`)
    : m(msg({ context: "release track" })`Stable`);
}

export function updateTooltip(state: DesktopUpdateState, m: M): string {
  if (
    state.notAppliedVersion !== undefined &&
    (state.status === "available" || state.status === "downloaded") &&
    downloadedVersionOf(state) === state.notAppliedVersion
  ) {
    return m(msg`Update ${{ version: state.notAppliedVersion }} did not apply. Click to retry.`);
  }
  if (
    (state.status === "available" || state.status === "error") &&
    state.errorContext === "download" &&
    state.availableVersion
  ) {
    return m(msg`Download failed for ${{ version: state.availableVersion }}. Click to retry.`);
  }
  if (state.status === "available") {
    return state.availableVersion === null
      ? m(msg("Update available ready to download"))
      : m(msg`Update ${{ version: state.availableVersion }} ready to download`);
  }
  if (state.status === "downloading") {
    return typeof state.downloadPercent === "number"
      ? m(msg`Downloading update (${{ percent: Math.floor(state.downloadPercent) }}%)`)
      : m(msg("Downloading update"));
  }
  if (state.status === "downloaded") {
    if (state.errorContext === "install" && state.downloadedVersion) {
      return m(msg`Install failed for ${{ version: state.downloadedVersion }}. Click to retry.`);
    }
    const version = state.downloadedVersion ?? state.availableVersion;
    return version === null
      ? m(msg("Update ready downloaded. Click to restart and install."))
      : m(msg`Update ${{ version }} downloaded. Click to restart and install.`);
  }
  if (state.status === "error") {
    if (state.errorContext === "install" && state.downloadedVersion) {
      return m(msg`Install failed for ${{ version: state.downloadedVersion }}. Click to retry.`);
    }
    if (state.downloadedVersion) {
      return m(
        msg`Update ${{ version: state.downloadedVersion }} downloaded. Click to restart and install.`,
      );
    }
    if (state.trackMismatch !== undefined) {
      return m(
        desktopTrackMismatchText({
          buildChannel: state.trackMismatch.buildChannel,
          savedChannel: state.channel,
        }),
      );
    }
    return state.message ?? m(msg("Update failed"));
  }
  const disabledReason = updateDisabledReason(state, m);
  if (disabledReason !== null) return disabledReason;
  // The updater discards every release of the other track, so "up to date" would be false here.
  const buildChannel = desktopUpdateChannelOf(state.currentVersion);
  if (state.status === "up-to-date" && buildChannel !== state.channel) {
    return m(
      msg`This ${{ build: channelLabel(buildChannel, m) }} build ignores ${{ track: channelLabel(state.channel, m) }} releases. Review the update track in Settings to finish the switch.`,
    );
  }
  return m(msg("Up to date"));
}

/** The hover card prints the version on its own line, so the plain titles leave it out. */
export function updateCardTitle(state: DesktopUpdateState, m: M): string {
  if (state.errorContext === null && state.notAppliedVersion !== downloadedVersionOf(state)) {
    if (state.status === "available") return m(msg("Update ready to download"));
    if (state.status === "downloaded") return m(msg("Update ready to install"));
  }
  return updateTooltip(state, m);
}

export function installConfirmationText(state: DesktopUpdateState, m: M): string {
  const version = state.downloadedVersion ?? state.availableVersion;
  return version
    ? m(
        msg`Install update ${{ version }} and restart T3 Code?

Any running tasks will be interrupted. Make sure you're ready before continuing.`,
      )
    : m(
        msg(
          "Install update and restart T3 Code?\n\nAny running tasks will be interrupted. Make sure you're ready before continuing.",
        ),
      );
}

export function canCheckForUpdate(state: DesktopUpdateState | null): boolean {
  if (!state || !state.enabled) return false;
  return (
    state.status !== "checking" && state.status !== "downloading" && state.status !== "disabled"
  );
}

export function updateDisabledReason(state: DesktopUpdateState | null, m: M): string | null {
  if (!state || (state.enabled && state.status !== "disabled")) return null;
  return state.message?.trim() || m(msg("Automatic updates are not available in this build."));
}

/** Feed times read "3h ago"; build days from a prerelease version read "today" or "2d ago". */
export function releaseAgeText(releasedAt: string, nowMs: number, m: M): string {
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(releasedAt);
  if (!day) return formatRelativeTimeLabel(releasedAt, m, nowMs);
  const now = new Date(nowMs);
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
  const days = Math.round(
    (today - Date.UTC(Number(day[1]), Number(day[2]) - 1, Number(day[3]))) / 86_400_000,
  );
  return days <= 0 ? m(msg("today")) : m(msg`${{ days }}d ago`);
}

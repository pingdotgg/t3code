import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import type {
  DesktopBridge,
  DesktopUpdateChannel,
  DesktopUpdateState,
} from "@t3tools/contracts/ipc";
import { acceptsTrackSwitchRelease } from "@t3tools/shared/cliRelease";
import { mSource, getMessages, msg } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";

type TrackSwitchBridge = Pick<DesktopBridge, "setUpdateChannel">;

/** Saves the track, then, when this app must reinstall, finds a build the database check covers.
 * The saved track is the user's intent and stays even when no such build is ready yet: a track
 * saved toward Stable never offers an older build outside a guarded switch, and "Switch them"
 * retries. Saving when nothing reinstalls lets picking the old track undo a partial switch. */
export async function prepareLocalTrackSwitch(
  bridge: TrackSwitchBridge,
  input: {
    readonly channel: DesktopUpdateChannel;
    readonly version: string;
    readonly reinstall: boolean;
  },
): Promise<
  | { readonly ok: true; readonly local: DesktopUpdateState | null }
  | { readonly ok: false; readonly message: string }
> {
  const m = await getMessages();
  let local: DesktopUpdateState;
  try {
    // A build on another track re-checks the feed, older releases allowed down to the checked one.
    local = await bridge.setUpdateChannel(
      input.channel,
      input.reinstall ? input.version : undefined,
    );
  } catch (error) {
    return {
      ok: false,
      message:
        error instanceof Error
          ? (thrownErrorMessage(error, m) ?? error.message)
          : m(msg("The update track did not change.")),
    };
  }
  if (!input.reinstall) return { ok: true, local: null };
  const found = local.downloadedVersion ?? local.availableVersion;
  if (
    (local.status === "available" || local.status === "downloaded") &&
    found !== null &&
    acceptsTrackSwitchRelease(found, input.channel, input.version)
  ) {
    return { ok: true, local };
  }
  return {
    ok: false,
    message:
      found !== null
        ? m(
            msg`This app found ${{ found }}, which is older than ${{ version: input.version }}. Try again in a few minutes.`,
          )
        : (local.message ??
          m(msg`This app found no build of ${{ version: input.version }} to install.`)),
  };
}

/** When no machine moves, confirming only saves the track; when that track is already saved too,
 * confirming would do nothing. Track-only hosts are not rows but still get a request. */
export function nothingToMove(
  input: {
    readonly label: string;
    readonly channel: DesktopUpdateChannel;
    // Null until the desktop reports it; an unknown track may still need saving.
    readonly savedChannel: DesktopUpdateChannel | null;
    readonly switchesLocal: boolean;
    readonly crossesLocal: boolean;
    readonly rows: ReadonlyArray<{ readonly skipped: string | null }>;
    readonly hasTargets: boolean;
  },
  resolve: MessageResolver = mSource,
): { readonly note: string | null; readonly disabledReason: string | null } {
  if (input.switchesLocal || input.rows.some((row) => row.skipped === null)) {
    return { note: null, disabledReason: null };
  }
  const label = input.label;
  const allOnTrack = input.rows.length === 0 && !input.crossesLocal;
  if (!input.hasTargets && input.savedChannel === input.channel) {
    return {
      note: null,
      disabledReason: allOnTrack
        ? resolve(msg`Every connected machine is already on ${{ label }}.`)
        : resolve(msg`No machine can switch to ${{ label }} now.`),
    };
  }
  return {
    note: allOnTrack
      ? resolve(msg`Every connected machine is already on ${{ label }}. This only saves the track.`)
      : resolve(msg`No machine can switch to ${{ label }} now. This only saves the track.`),
    disabledReason: null,
  };
}

/**
 * Whether this app stays put while connected machines move: its updater is off, as for a .deb
 * install or without a feed. Off only because a policy rules out its nightly channel, it moves.
 */
export function localUpdaterStaysPut(
  state: Pick<DesktopUpdateState, "enabled" | "channelBlockedByPolicy"> | null | undefined,
  target: DesktopUpdateChannel,
): boolean {
  return (
    state?.enabled === false && !(target === "latest" && state.channelBlockedByPolicy === true)
  );
}

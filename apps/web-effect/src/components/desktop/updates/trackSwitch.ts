import type { DesktopUpdateChannel, DesktopUpdateState } from "@t3tools/contracts";
import { desktopUpdateChannelOf } from "@t3tools/shared/cliRelease";
import { msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import { channelLabel } from "./updateLogic.ts";

// Port of apps/web's updateEverything.logic.ts track-switch database checks.

/** The latest release on the track a switch moves to, as npm reports it. */
export interface ChannelSwitchRelease {
  readonly channel: DesktopUpdateChannel;
  readonly version: string;
  readonly databaseMigration: number | undefined;
}

export interface HostedServer {
  readonly connected: boolean;
  readonly databaseMigration: number | undefined;
}

type ChannelSwitchBlock = "server-predates-checks" | "release-predates-checks" | "unsupported";

/** Stable and Nightly each build their own commits, so either can hold migrations the other lacks.
 * Crossing tracks needs proof that the target release knows every migration the database holds. */
function channelSwitchBlock(
  fromVersion: string,
  release: ChannelSwitchRelease,
  currentMigration: number | undefined,
): ChannelSwitchBlock | null {
  if (desktopUpdateChannelOf(fromVersion) === release.channel) return null;
  // Servers and releases from before this check report no migration number.
  if (currentMigration === undefined) return "server-predates-checks";
  if (release.databaseMigration === undefined) return "release-predates-checks";
  return currentMigration > release.databaseMigration ? "unsupported" : null;
}

/** Why a connected machine on `fromVersion` cannot switch to `release`, or null. */
export function channelSwitchBlockReason(
  fromVersion: string,
  release: ChannelSwitchRelease,
  currentMigration: number | undefined,
  m: MFunctionType,
): string | null {
  const block = channelSwitchBlock(fromVersion, release, currentMigration);
  if (block === null) return null;
  const from = channelLabel(desktopUpdateChannelOf(fromVersion), m);
  const to = channelLabel(release.channel, m);
  const version = release.version;
  switch (block) {
    case "server-predates-checks":
      return m(msg("its server predates database checks; update it on {from} first", { from }));
    case "release-predates-checks":
      return m(
        msg("{version} predates database checks; wait for a newer {to} release", { version, to }),
      );
    case "unsupported":
      return m(
        msg(
          "its database has changes {version} does not support yet; stay on {from} until {to} has them",
          { version, from, to },
        ),
      );
  }
}

/** This app's reinstall restarts every server it hosts, so each of their databases must allow the
 * switch. `backendCount` is the desktop's own inventory: a backend still starting, or one this
 * page cannot see, has no entry in `hosted`, which blocks the switch. With Local environment off
 * this app runs no server, so its reinstall restarts none. */
export function localSwitchBlockReason(
  appVersion: string,
  release: ChannelSwitchRelease,
  hosted: ReadonlyArray<HostedServer>,
  backendCount: number,
  localEnvironmentEnabled: boolean,
  m: MFunctionType,
): string | null {
  if (!localEnvironmentEnabled || desktopUpdateChannelOf(appVersion) === release.channel) {
    return null;
  }
  if (
    hosted.length === 0 ||
    hosted.length < backendCount ||
    hosted.some((server) => !server.connected)
  ) {
    return m(
      msg(
        "This app cannot switch: its server is not connected, so its database cannot be checked.",
      ),
    );
  }
  const block = hosted
    .map((server) => channelSwitchBlock(appVersion, release, server.databaseMigration))
    .find((reason): reason is ChannelSwitchBlock => reason !== null);
  if (block === undefined) return null;
  const from = channelLabel(desktopUpdateChannelOf(appVersion), m);
  const to = channelLabel(release.channel, m);
  const version = release.version;
  switch (block) {
    case "server-predates-checks":
      return m(
        msg(
          "This app cannot switch: its server predates database checks; update it on {from} first.",
          { from },
        ),
      );
    case "release-predates-checks":
      return m(
        msg(
          "This app cannot switch: {version} predates database checks; wait for a newer {to} release.",
          { version, to },
        ),
      );
    case "unsupported":
      return m(
        msg(
          "This app cannot switch: its database has changes {version} does not support yet; stay on {from} until {to} has them.",
          { version, from, to },
        ),
      );
  }
}

/**
 * Whether this app stays put on a switch: its updater is off, as for a .deb install or without a
 * feed. Off only because a policy rules out its nightly channel, it moves.
 */
export function localUpdaterStaysPut(
  state: Pick<DesktopUpdateState, "enabled" | "channelBlockedByPolicy"> | null,
  target: DesktopUpdateChannel,
): boolean {
  return (
    state?.enabled === false && !(target === "latest" && state.channelBlockedByPolicy === true)
  );
}

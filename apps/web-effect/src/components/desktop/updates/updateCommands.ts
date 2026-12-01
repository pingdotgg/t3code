import { Command, Subscription } from "@effect/ui";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { DesktopUpdateChannelSchema, DesktopUpdateStateSchema } from "@t3tools/contracts";
import { acceptsTrackSwitchRelease, desktopUpdateChannelOf } from "@t3tools/shared/cliRelease";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";

import { messagesFor } from "../../../i18n/messages.ts";
import * as DesktopHost from "../../../services/DesktopHost.ts";
import * as Confirm from "../../../ui/Confirm.ts";
import * as Toast from "../../../ui/Toast.ts";
import { localSwitchBlockReason, localUpdaterStaysPut } from "./trackSwitch.ts";
import { channelLabel, installConfirmationText } from "./updateLogic.ts";
import { UpdateTracks } from "./UpdateTracks.ts";

// The desktop update actions the sidebar pill and Settings → About share. Each ends in an
// `UpdateOutcome`, which `outcomeToasts` turns into the toasts apps/web showed.

export const UpdateOutcome = Schema.Struct({
  failure: Schema.NullOr(Schema.Struct({ title: Schema.String, description: Schema.String })),
  /** A download that finished here, for the "Update downloaded" toast. */
  downloaded: Schema.Boolean,
});
export type UpdateOutcome = typeof UpdateOutcome.Type;

const OK: UpdateOutcome = { failure: null, downloaded: false };

const fail = (title: string, description: string): UpdateOutcome => ({
  failure: { title, description },
  downloaded: false,
});

const causeText = (error: DesktopHost.DesktopHostError, m: MFunctionType, fallback: string) =>
  (error._tag === "DesktopHostCallError" ? thrownErrorMessage(error.cause, m) : null) ??
  error.message ??
  fallback;

/** The updater's state as it changes; nothing in the browser build. */
export const updateStateSubscription = <M>(
  key: string,
  toMessage: (state: typeof DesktopUpdateStateSchema.Type) => M,
) =>
  Subscription.make(
    key,
    Stream.unwrap(
      Effect.map(Effect.service(DesktopHost.DesktopHost), (host) =>
        host.updateState.pipe(Stream.map(toMessage)),
      ),
    ),
  );

export class CheckForDesktopUpdate extends Command.Service<CheckForDesktopUpdate>()(
  "desktop-updates/CheckForDesktopUpdate",
  { args: { locale: Schema.String }, success: UpdateOutcome, mode: "queue" },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const host = yield* DesktopHost.DesktopHost;
      return ({ locale }) => {
        const m = messagesFor(locale);
        const title = m(msg("Could not check for updates"));
        return host.checkForUpdate.pipe(
          Effect.map((result) =>
            result.checked
              ? OK
              : fail(
                  title,
                  result.state.message ??
                    m(msg("Automatic updates are not available in this build.")),
                ),
          ),
          Effect.catch((error) =>
            Effect.succeed(fail(title, causeText(error, m, m(msg("Update check failed."))))),
          ),
        );
      };
    }),
  );
}

export class DownloadDesktopUpdate extends Command.Service<DownloadDesktopUpdate>()(
  "desktop-updates/DownloadDesktopUpdate",
  { args: { locale: Schema.String }, success: UpdateOutcome, mode: "queue" },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const host = yield* DesktopHost.DesktopHost;
      return ({ locale }) => {
        const m = messagesFor(locale);
        return host.downloadUpdate.pipe(
          Effect.map((result): UpdateOutcome => {
            const error = DesktopHost.updateActionError(result);
            return error === null
              ? { failure: null, downloaded: result.completed }
              : fail(m(msg("Could not download update")), error);
          }),
          Effect.catch((error) =>
            Effect.succeed(
              fail(
                m(msg("Could not start update download")),
                causeText(error, m, m(msg("An unexpected error occurred."))),
              ),
            ),
          ),
        );
      };
    }),
  );
}

/** Asks first, as apps/web does: installing quits T3 Code and interrupts running tasks. */
export class InstallDesktopUpdate extends Command.Service<InstallDesktopUpdate>()(
  "desktop-updates/InstallDesktopUpdate",
  {
    args: { locale: Schema.String, state: DesktopUpdateStateSchema },
    success: UpdateOutcome,
    mode: "queue",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const host = yield* DesktopHost.DesktopHost;
      return ({ locale, state }) =>
        Effect.gen(function* () {
          const m = messagesFor(locale);
          const [title, ...rest] = installConfirmationText(state, m).split("\n\n");
          const confirmed = yield* Confirm.ask({
            title: title ?? "",
            description: rest.length > 0 ? rest.join("\n\n") : undefined,
            confirmLabel: m(msg("Install")),
          });
          if (!confirmed) return OK;
          return yield* host.installUpdate().pipe(
            Effect.map((result): UpdateOutcome => {
              // Refused (another build is pending): point at the update button, as apps/web does.
              if (!result.accepted) return { failure: null, downloaded: true };
              const error = DesktopHost.updateActionError(result);
              return error === null ? OK : fail(m(msg("Could not install update")), error);
            }),
            Effect.catch((error) =>
              Effect.succeed(
                fail(
                  m(msg("Could not install update")),
                  causeText(error, m, m(msg("Install failed."))),
                ),
              ),
            ),
          );
        });
    }),
  );
}

export class OpenReleaseNotes extends Command.Service<OpenReleaseNotes>()(
  "desktop-updates/OpenReleaseNotes",
  { args: { url: Schema.String, locale: Schema.String }, success: UpdateOutcome },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const host = yield* DesktopHost.DesktopHost;
      return ({ url, locale }) =>
        host.openExternal(url).pipe(
          Effect.orElseSucceed(() => false),
          Effect.map((opened) =>
            opened ? OK : fail(messagesFor(locale)(msg("Unable to open release notes")), ""),
          ),
        );
    }),
  );
}

/**
 * apps/web's UpdateTrackSwitchDialog for this app: look up the newest release on `channel`,
 * refuse when a database this app hosts holds migrations that release lacks, ask, save the
 * track, then download and install only a build at or past the checked release. Connected
 * machines are not moved from here.
 */
export class SwitchUpdateTrack extends Command.Service<SwitchUpdateTrack>()(
  "desktop-updates/SwitchUpdateTrack",
  {
    args: {
      locale: Schema.String,
      channel: DesktopUpdateChannelSchema,
      state: DesktopUpdateStateSchema,
      appVersion: Schema.String,
    },
    success: UpdateOutcome,
    mode: "queue",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const host = yield* DesktopHost.DesktopHost;
      const tracks = yield* UpdateTracks;
      return ({ locale, channel, state, appVersion }) =>
        Effect.gen(function* () {
          const m = messagesFor(locale);
          const label = channelLabel(channel, m);
          const title = m(msg("Could not switch to {label}", { label }));

          const release = yield* tracks.latestRelease(channel, m);
          if (release === null) {
            return fail(
              title,
              m(
                msg(
                  "Could not find the latest {label} release in this environment's npm registry.",
                  { label },
                ),
              ),
            );
          }
          const crossesLocal = desktopUpdateChannelOf(appVersion) !== channel;
          const updatesOff = localUpdaterStaysPut(state, channel);
          // After a partial switch this app may already be on the track; then it only saves it.
          const switchesLocal = crossesLocal && !updatesOff;
          if (switchesLocal) {
            const backends = yield* host.localBackends;
            // This app's reinstall restarts every server it hosts, so each database must allow it.
            const blocked = localSwitchBlockReason(
              appVersion,
              release,
              yield* tracks.hostedServers,
              backends.count,
              backends.enabled,
              m,
            );
            if (blocked !== null) return fail(title, blocked);
          } else if (state.channel === channel) {
            return fail(
              title,
              crossesLocal
                ? m(msg("No machine can switch to {label} now.", { label }))
                : m(msg("Every connected machine is already on {label}.", { label })),
            );
          }

          const notes = [
            ...(switchesLocal
              ? [`T3 Code ${release.version}`]
              : [
                  crossesLocal
                    ? m(
                        msg("No machine can switch to {label} now. This only saves the track.", {
                          label,
                        }),
                      )
                    : m(
                        msg(
                          "Every connected machine is already on {label}. This only saves the track.",
                          { label },
                        ),
                      ),
                ]),
            ...(crossesLocal && updatesOff
              ? [m(msg("This app's updates are off here, so reinstall it yourself to switch."))]
              : []),
            ...(switchesLocal && isMacPlatform(navigator.platform)
              ? [m(msg("If T3 Code does not reopen after it restarts, open it again."))]
              : []),
          ];
          const confirmed = yield* Confirm.ask({
            title: m(msg("Switch to {label}?", { label })),
            description: notes.join("\n\n"),
            confirmLabel: m(msg("Switch to {label}", { label })),
          });
          if (!confirmed) return OK;

          // A build on another track re-checks the feed, older releases allowed down to the
          // checked one. The saved track is the user's intent and stays even when no such build
          // is ready yet.
          const local = yield* host.setUpdateChannel(
            channel,
            switchesLocal ? release.version : undefined,
          );
          if (!switchesLocal) return OK;
          const found = local.downloadedVersion ?? local.availableVersion;
          if (
            !(local.status === "available" || local.status === "downloaded") ||
            found === null ||
            !acceptsTrackSwitchRelease(found, channel, release.version)
          ) {
            return fail(
              title,
              found !== null
                ? m(
                    msg(
                      "This app found {found}, which is older than {version}. Try again in a few minutes.",
                      { found, version: release.version },
                    ),
                  )
                : (local.message ??
                    m(
                      msg("This app found no build of {version} to install.", {
                        version: release.version,
                      }),
                    )),
            );
          }
          if (local.status === "available") {
            const downloaded = yield* host.downloadUpdate;
            const error = DesktopHost.updateActionError(downloaded);
            if (error !== null) return fail(m(msg("Could not download update")), error);
          }
          // Install only a build the database check covers, pinned so nothing replaces it.
          const current = yield* host.updateState.pipe(Stream.runHead);
          const downloadedVersion = Option.match(current, {
            onNone: () => null,
            onSome: (next) => next.downloadedVersion,
          });
          if (
            downloadedVersion === null ||
            !acceptsTrackSwitchRelease(downloadedVersion, channel, release.version)
          ) {
            return fail(
              m(msg("Could not install update")),
              downloadedVersion === null
                ? m(
                    msg("This app downloaded nothing, not {version} or newer.", {
                      version: release.version,
                    }),
                  )
                : m(
                    msg("This app downloaded {downloaded}, not {version} or newer.", {
                      downloaded: downloadedVersion,
                      version: release.version,
                    }),
                  ),
            );
          }
          const installed = yield* host.installUpdate(downloadedVersion);
          const error = DesktopHost.updateActionError(installed);
          return error === null ? OK : fail(m(msg("Could not install update")), error);
        }).pipe(
          Effect.catch((error) => {
            const m = messagesFor(locale);
            return Effect.succeed(
              fail(
                m(msg("Could not switch to {label}", { label: channelLabel(channel, m) })),
                error._tag === "TrackReleaseError"
                  ? error.message
                  : causeText(error, m, m(msg("An unexpected error occurred."))),
              ),
            );
          }),
        );
    }),
  );
}

export const updateCommandLayers = [
  CheckForDesktopUpdate.layer,
  DownloadDesktopUpdate.layer,
  InstallDesktopUpdate.layer,
  OpenReleaseNotes.layer,
  SwitchUpdateTrack.layer,
] as const;

/** The toast an outcome shows, or null. */
export function outcomeToast(outcome: UpdateOutcome, m: MFunctionType) {
  if (outcome.failure !== null) {
    return Toast.add({
      id: "desktop-update",
      variant: "error",
      title: outcome.failure.title,
      description: outcome.failure.description || undefined,
    });
  }
  if (outcome.downloaded) {
    return Toast.add({
      id: "desktop-update",
      variant: "success",
      title: m(msg("Update downloaded")),
      description: m(msg("Restart the app from the update button to install it.")),
    });
  }
  return null;
}

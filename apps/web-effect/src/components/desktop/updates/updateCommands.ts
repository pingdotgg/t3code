import * as Command from "effect/ui/Command";
import * as Subscription from "effect/ui/Subscription";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { DesktopUpdateStateSchema, type DesktopUpdateState } from "@t3tools/contracts/ipc";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { msg } from "gt-i18n";
import type { M as Messages } from "gt-i18n";

import { messagesFor } from "../../../i18n/messages.ts";
import * as DesktopHost from "../../../services/DesktopHost.ts";
import type * as ConfirmDialog from "../../../ui/ConfirmDialog.ts";
import * as Toast from "../../../ui/Toast.ts";
import { installConfirmationText, updateTooltip } from "../../../domain/updates/updateLogic.ts";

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

const causeText = (error: DesktopHost.DesktopHostError, m: Messages, fallback: string) =>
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
  {
    args: {
      locale: Schema.String,
      /** A managed policy's reason updates are off, which apps/web names first. */
      denial: Schema.optional(Schema.NullOr(Schema.String)),
    },
    success: UpdateOutcome,
    mode: "queue",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const host = yield* DesktopHost.DesktopHost;
      return ({ locale, denial }) => {
        const m = messagesFor(locale);
        const title = m(msg("Could not check for updates"));
        return host.checkForUpdate.pipe(
          Effect.map((result) =>
            result.checked
              ? OK
              : fail(
                  title,
                  denial ??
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

/** apps/web's question before installing: it quits T3 Code and interrupts running tasks. */
export const installQuestion = (state: DesktopUpdateState, m: Messages): ConfirmDialog.Question => {
  const [title, ...rest] = installConfirmationText(state, m).split("\n\n");
  return {
    title: title ?? "",
    description: rest.length > 0 ? rest.join("\n\n") : undefined,
    confirmLabel: m(msg("Install")),
  };
};

/**
 * Installs once the caller's `installQuestion` was confirmed: the version it named, so a newer
 * build that finished downloading meanwhile isn't installed without being asked about.
 */
export class InstallDesktopUpdate extends Command.Service<InstallDesktopUpdate>()(
  "desktop-updates/InstallDesktopUpdate",
  {
    args: { locale: Schema.String, expectedVersion: Schema.String },
    success: UpdateOutcome,
    mode: "queue",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const host = yield* DesktopHost.DesktopHost;
      return ({ locale, expectedVersion }) =>
        Effect.gen(function* () {
          const m = messagesFor(locale);
          return yield* host.installUpdate(expectedVersion).pipe(
            Effect.map((result): UpdateOutcome => {
              if (!result.accepted) {
                // The downloaded build changed since the question: say what is ready now.
                return result.state.downloadedVersion !== expectedVersion
                  ? fail(m(msg("Could not install update")), updateTooltip(result.state, m))
                  : { failure: null, downloaded: true };
              }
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

export const updateCommandLayers = [
  CheckForDesktopUpdate.layer,
  DownloadDesktopUpdate.layer,
  InstallDesktopUpdate.layer,
  OpenReleaseNotes.layer,
] as const;

/** The toast an outcome shows, or null. */
export function outcomeToast(outcome: UpdateOutcome, m: Messages) {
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

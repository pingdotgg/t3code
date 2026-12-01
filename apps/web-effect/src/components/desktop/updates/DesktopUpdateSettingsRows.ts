import { Command, Component, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import { DesktopUpdateStateSchema } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { msg } from "gt-i18n";
import { TriangleAlert } from "lucide";

import { I18n } from "../../../i18n/I18n.ts";
import { messagesFor } from "../../../i18n/messages.ts";
import {
  Alert,
  AlertDescription,
  AlertTitle,
  Button,
  CopyButton,
  LucideIcon,
  Settings,
  Tooltip,
} from "../../../ui/index.ts";
import * as Toast from "../../../ui/Toast.ts";
import {
  CheckForDesktopUpdate,
  DownloadDesktopUpdate,
  InstallDesktopUpdate,
  OpenReleaseNotes,
  outcomeToast,
  UpdateOutcome,
  updateCommandLayers,
  updateStateSubscription,
} from "./updateCommands.ts";
import {
  arm64IntelWarningText,
  canCheckForUpdate,
  channelLabel,
  downloadedVersionOf,
  releaseUrlOf,
  resolveUpdateAction,
  showsArm64IntelWarning,
  updateDisabledReason,
  updateTooltip,
} from "./updateLogic.ts";

// Settings → About in the desktop app: apps/web's AboutVersionSection version row (check,
// download, install), the update track it follows, and the Rosetta warning. Switching tracks
// needs apps/web's update-everything run, which this app does not have yet, so the track shows
// read-only.

export const DesktopUpdateSettingsRowsProps = Schema.Struct({
  /** The version the page reports before the updater does. */
  fallbackVersion: Schema.NullOr(Schema.String),
});

const DesktopUpdateSettingsRowsMessage = UiSchema.TaggedEnum({
  ReceivedUpdateState: { state: DesktopUpdateStateSchema },
  PressedUpdateButton: {},
  PressedReleaseNotes: { url: Schema.String },
  CompletedUpdateAction: { outcome: UpdateOutcome },
});

export const DesktopUpdateSettingsRows = Html.component({
  name: "DesktopUpdateSettingsRows",
  props: DesktopUpdateSettingsRowsProps,
  model: Schema.Struct({
    state: Schema.NullOr(DesktopUpdateStateSchema),
    pending: Schema.Boolean,
  }),
  message: DesktopUpdateSettingsRowsMessage,
  reads: { i18n: I18n },
})
  .make({
    init: () => ({ state: null, pending: false }),
    subscriptions: () => [
      updateStateSubscription("desktop-update-state", (state) =>
        DesktopUpdateSettingsRowsMessage.ReceivedUpdateState({ state }),
      ),
    ],
    update: {
      ReceivedUpdateState: ($, { state }) => $.evolve({ state }),
      PressedUpdateButton: ($) => {
        const { state, pending } = $.model;
        if (pending || state === null) return $.model;
        const locale = $.reads.i18n.locale;
        const action = resolveUpdateAction(state);
        const completed = (outcome: UpdateOutcome) =>
          DesktopUpdateSettingsRowsMessage.CompletedUpdateAction({ outcome });
        const started = $.evolve({ pending: true });
        // Here a download finishes quietly, as apps/web's About page does.
        if (action === "download") {
          return started.run(
            DownloadDesktopUpdate.make({ locale }).pipe(
              Command.map((outcome) => completed({ ...outcome, downloaded: false })),
            ),
          );
        }
        if (action === "install") {
          return started.run(
            InstallDesktopUpdate.make({ locale, state }).pipe(Command.map(completed)),
          );
        }
        if (!canCheckForUpdate(state)) return $.model;
        return started.run(CheckForDesktopUpdate.make({ locale }).pipe(Command.map(completed)));
      },
      PressedReleaseNotes: ($, { url }) =>
        $.run(
          OpenReleaseNotes.make({ url, locale: $.reads.i18n.locale }).pipe(
            Command.map((outcome) =>
              DesktopUpdateSettingsRowsMessage.CompletedUpdateAction({ outcome }),
            ),
          ),
        ),
      CompletedUpdateAction: ($, { outcome }) => {
        const toast = outcomeToast(outcome, messagesFor($.reads.i18n.locale));
        const step = $.evolve({ pending: false });
        return toast === null ? step : step.send(Toast.Owner, toast);
      },
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const { state, pending } = model;
      // apps/web shows the app's own build version; a dev shell's updater reports Electron's.
      const version =
        (import.meta.env.APP_VERSION as string | undefined) ?? h.props.fallbackVersion;
      const action = state === null ? "none" : resolveUpdateAction(state);
      const buttonLabel =
        action === "download"
          ? m(msg("Download"))
          : action === "install"
            ? m(msg("Install"))
            : state?.status === "checking"
              ? m(msg("Checking…"))
              : state?.status === "downloading"
                ? m(msg("Downloading…"))
                : state?.status === "up-to-date"
                  ? m(msg("Up to Date"))
                  : m(msg("Check for Updates"));
      const disabled =
        pending ||
        (action === "none" ? !canCheckForUpdate(state) : state?.status === "downloading");
      const description =
        action !== "none"
          ? m(msg("Update available."))
          : (updateDisabledReason(state, m) ?? m(msg("Current version of the application.")));
      const releaseUrl =
        state !== null && action !== "none" ? releaseUrlOf(downloadedVersionOf(state)) : null;
      const tooltip = state === null ? null : updateTooltip(state, m);
      const button = Button(h, {
        size: "sm",
        variant: "outline",
        disabled,
        onPress: DesktopUpdateSettingsRowsMessage.PressedUpdateButton(),
      }).children(buttonLabel);

      return h.div.class("contents").children(
        Settings.Row(h, {
          id: "app-version",
          title: h.span.class("inline-flex items-center gap-2").children(
            m(msg("Version")),
            version
              ? h.span.class("inline-flex items-center gap-0.5").children(
                  h.code
                    .class("font-mono text-[11px] font-medium text-muted-foreground")
                    .children(version),
                  CopyButton(h, {
                    key: "copy-version",
                    text: version,
                    label: m(msg("Copy version {version}", { version })),
                    tooltip: m(msg("Copy version")),
                    variant: "ghost-muted",
                    size: "icon-micro",
                    iconOnly: true,
                  }),
                )
              : null,
          ),
          description,
          control: h.div.class("flex items-center gap-2").children(
            releaseUrl === null
              ? null
              : Button(h, {
                  size: "sm",
                  variant: "ghost",
                  onPress: DesktopUpdateSettingsRowsMessage.PressedReleaseNotes({
                    url: releaseUrl,
                  }),
                }).children(m(msg("Release notes"))),
            tooltip === null
              ? button
              : Tooltip.Trigger(h, {
                  key: "update-button",
                  label: tooltip,
                  // A disabled button gets no pointer events; the span keeps the tooltip.
                  render: (trigger) => trigger(h.span.class("inline-flex")).children(button),
                }),
          ),
        }),
        state === null
          ? null
          : Settings.Row(h, {
              id: "update-track",
              title: m(msg("Update track")),
              control: h.span
                .class("text-sm text-muted-foreground")
                .children(channelLabel(state.channel, m)),
            }),
        state !== null && showsArm64IntelWarning(state)
          ? h.div
              .class("px-3 pb-3 sm:px-4")
              .children(
                Alert(h, { variant: "warning" }).children(
                  LucideIcon(h, TriangleAlert, { size: 16 }),
                  AlertTitle(h).children(m(msg("Intel build on Apple Silicon"))),
                  AlertDescription(h).children(arm64IntelWarningText(state, m)),
                ),
              )
          : null,
      );
    },
  })
  .pipe(Component.provide([...updateCommandLayers]));

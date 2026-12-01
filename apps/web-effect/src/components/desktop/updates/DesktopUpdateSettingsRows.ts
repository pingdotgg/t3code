import { Command, Component, UiSchema } from "@effect/ui";
import { Html } from "@effect/ui/html";
import {
  type DesktopUpdateChannel,
  DesktopUpdateChannelSchema,
  DesktopUpdateStateSchema,
} from "@t3tools/contracts";
import { desktopUpdateChannelOf } from "@t3tools/shared/cliRelease";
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
  NativeSelect,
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
  SwitchUpdateTrack,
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
// download, install), the update track switch, and the Rosetta warning. A switch moves this app
// only; connected machines keep their track (apps/web moves them in its update-everything run).

/** apps/web shows the app's own build version; a dev shell's updater reports Electron's. */
const BUILD_VERSION = import.meta.env.APP_VERSION as string | undefined;

export const DesktopUpdateSettingsRowsProps = Schema.Struct({
  /** The version the page reports before the updater does. */
  fallbackVersion: Schema.NullOr(Schema.String),
});

const DesktopUpdateSettingsRowsMessage = UiSchema.TaggedEnum({
  ReceivedUpdateState: { state: DesktopUpdateStateSchema },
  PressedUpdateButton: {},
  PressedReleaseNotes: { url: Schema.String },
  PickedUpdateTrack: { channel: DesktopUpdateChannelSchema },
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
      PickedUpdateTrack: ($, { channel }) => {
        const { state, pending } = $.model;
        if (pending || state === null) return $.model;
        return $.evolve({ pending: true }).run(
          SwitchUpdateTrack.make({
            locale: $.reads.i18n.locale,
            channel,
            state,
            appVersion: BUILD_VERSION ?? state.currentVersion,
          }).pipe(
            Command.map((outcome) =>
              DesktopUpdateSettingsRowsMessage.CompletedUpdateAction({ outcome }),
            ),
          ),
        );
      },
      CompletedUpdateAction: ($, { outcome }) => {
        const toast = outcomeToast(outcome, messagesFor($.reads.i18n.locale));
        const step = $.evolve({ pending: false });
        return toast === null ? step : step.send(Toast.Owner, toast);
      },
    },
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const { state, pending } = model;
      const version = BUILD_VERSION ?? h.props.fallbackVersion;
      // A switch that failed part way leaves this app on the other track. With its updater
      // off, a switch cannot move it, so it does not count.
      const appOffTrack =
        state !== null &&
        state.enabled !== false &&
        desktopUpdateChannelOf(BUILD_VERSION ?? state.currentVersion) !== state.channel;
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
                : state?.status === "up-to-date" && !appOffTrack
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
              description: appOffTrack
                ? h.span.children(
                    m(
                      msg(
                        "{count, plural, one {{count} machine still runs {track}.} other {{count} machines still run {track}.}}",
                        {
                          count: 1,
                          track: channelLabel(
                            state.channel === "nightly" ? "latest" : "nightly",
                            m,
                          ),
                        },
                      ),
                    ),
                    " ",
                    Button(h, {
                      size: "xs",
                      variant: "link",
                      disabled: pending,
                      onPress: DesktopUpdateSettingsRowsMessage.PickedUpdateTrack({
                        channel: state.channel,
                      }),
                    }).children(m(msg("Review"))),
                  )
                : m(msg("Switches this app when its database supports the target release.")),
              control: NativeSelect(h, {
                label: m(msg("Update track")),
                value: state.channel as DesktopUpdateChannel,
                size: "sm",
                width: "w-full sm:w-40",
                disabled: pending,
                options: [
                  { value: "latest", label: channelLabel("latest", m) },
                  { value: "nightly", label: channelLabel("nightly", m) },
                ],
                onChange: (channel) =>
                  channel === state.channel
                    ? undefined
                    : DesktopUpdateSettingsRowsMessage.PickedUpdateTrack({ channel }),
              }),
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

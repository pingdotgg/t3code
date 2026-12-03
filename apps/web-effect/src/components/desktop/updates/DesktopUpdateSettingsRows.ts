import { Command, Component, UiSchema } from "effect/ui";
import { Html } from "effect/ui/html";
import {
  type DesktopUpdateChannel,
  DesktopUpdateChannelSchema,
  DesktopUpdateStateSchema,
  EnvironmentId,
} from "@t3tools/contracts";
import { desktopUpdateChannelOf } from "@t3tools/shared/cliRelease";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import * as Schema from "effect/Schema";
import { msg, plural, part as gtPart } from "gt-i18n";
import type { M } from "gt-i18n";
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
import * as ConfirmDialog from "../../../ui/ConfirmDialog.ts";
import * as Toast from "../../../ui/Toast.ts";
import {
  CheckForDesktopUpdate,
  DownloadDesktopUpdate,
  InstallDesktopUpdate,
  installQuestion,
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
} from "../../../domain/updates/updateLogic.ts";
import {
  CountRunningThreads,
  everythingCommandLayers,
  machinesSubscription,
  PlanTrackSwitch,
  runSubscription,
  StartTrackSwitch,
  TrackSwitchPlan,
} from "./everythingCommands.ts";
import {
  awaitsTrackSwitch,
  nothingToMove,
} from "../../../domain/updates/updateEverything.logic.ts";
import { UpdateEverythingDialog } from "./UpdateEverythingDialog.ts";
import { FleetMachinesSchema, planUpdateEverything } from "./updatePlan.ts";

// Settings → About in the desktop app: apps/web's AboutVersionSection version row (check,
// download, install), the update track switch with apps/web's UpdateTrackSwitchDialog (this app
// and every connected machine whose database allows it), and the Rosetta warning.

/** apps/web shows the app's own build version; a dev shell's updater reports Electron's. */
const BUILD_VERSION = import.meta.env.APP_VERSION as string | undefined;

const RestartIds = Schema.Struct({
  stopped: Schema.Array(EnvironmentId),
  continuing: Schema.Array(EnvironmentId),
});

export const DesktopUpdateSettingsRowsProps = Schema.Struct({
  /** The version the page reports before the updater does. */
  fallbackVersion: Schema.NullOr(Schema.String),
});

const DesktopUpdateSettingsRowsMessage = UiSchema.TaggedEnum({
  ReceivedUpdateState: { state: DesktopUpdateStateSchema },
  PressedUpdateButton: {},
  ConfirmedInstall: {},
  CancelledInstall: {},
  PressedReleaseNotes: { url: Schema.String },
  PickedUpdateTrack: { channel: DesktopUpdateChannelSchema },
  CompletedUpdateAction: { outcome: UpdateOutcome },
  ReceivedMachines: { machines: FleetMachinesSchema },
  ChangedRunActive: { active: Schema.Boolean },
  PlannedTrackSwitch: { plan: TrackSwitchPlan, restarting: RestartIds },
  FailedTrackSwitch: { title: Schema.String, reason: Schema.String },
  CountedRunningThreads: { stopped: Schema.Number, continuing: Schema.Number },
  PressedConfirmSwitch: {},
  PressedCancelSwitch: {},
  StartedTrackSwitch: {
    failure: Schema.NullOr(Schema.Struct({ title: Schema.String, description: Schema.String })),
  },
});

type RowsModel = {
  readonly state: typeof DesktopUpdateStateSchema.Type | null;
  readonly machines: typeof FleetMachinesSchema.Type;
  readonly switching: {
    readonly plan: TrackSwitchPlan;
    readonly running: { readonly stopped: number; readonly continuing: number } | null;
    readonly busy: boolean;
  } | null;
};

/** apps/web's UpdateTrackSwitchDialog: what moves, what is skipped and why, then confirm. */
function TrackSwitchDialog(
  h: Html.H<typeof DesktopUpdateSettingsRowsMessage.Type>,
  model: RowsModel,
  m: M,
  appVersion: string,
) {
  const switching = model.switching;
  if (switching === null) return null;
  const { plan, running, busy } = switching;
  const { release, switchesLocal, crossesLocal, updatesOff, localBlocked } = plan;
  const label = channelLabel(release.channel, m);
  const everything = planUpdateEverything({
    machines: model.machines,
    localUpdateVersion: switchesLocal ? release.version : null,
    appVersion,
    channelSwitch: release,
    m,
  });
  const idle = nothingToMove(
    {
      label,
      channel: release.channel,
      savedChannel: model.state?.channel ?? null,
      switchesLocal,
      crossesLocal,
      rows: everything.rows,
      hasTargets: everything.hasUpdates,
    },
    m,
  );
  return UpdateEverythingDialog(h, {
    key: "track-switch",
    open: true,
    m,
    title: m(msg`Switch to ${{ label }}?`),
    version: release.version,
    providerCount: 0,
    rows: everything.rows,
    running,
    notes: [
      ...(idle.note === null ? [] : [idle.note]),
      ...(crossesLocal && updatesOff
        ? [m(msg("This app's updates are off here, so reinstall it yourself to switch."))]
        : []),
      ...(switchesLocal && isMacPlatform(navigator.platform)
        ? [m(msg("If T3 Code does not reopen after it restarts, open it again."))]
        : []),
    ],
    confirmLabel: busy ? m(msg("Checking…")) : m(msg`Switch to ${{ label }}`),
    busy,
    disabledReason: switchesLocal && localBlocked !== null ? localBlocked : idle.disabledReason,
    onConfirm: DesktopUpdateSettingsRowsMessage.PressedConfirmSwitch(),
    onClose: DesktopUpdateSettingsRowsMessage.PressedCancelSwitch(),
  });
}

export const DesktopUpdateSettingsRows = Html.component({
  name: "DesktopUpdateSettingsRows",
  props: DesktopUpdateSettingsRowsProps,
  model: Schema.Struct({
    state: Schema.NullOr(DesktopUpdateStateSchema),
    pending: Schema.Boolean,
    machines: FleetMachinesSchema,
    /** A run is moving machines; a second one would replace its progress. */
    runActive: Schema.Boolean,
    switching: Schema.NullOr(
      Schema.Struct({
        plan: TrackSwitchPlan,
        running: Schema.NullOr(
          Schema.Struct({ stopped: Schema.Number, continuing: Schema.Number }),
        ),
        busy: Schema.Boolean,
      }),
    ),
    confirmingInstall: ConfirmDialog.State(Schema.Null),
  }),
  message: DesktopUpdateSettingsRowsMessage,
  reads: { i18n: I18n },
  // Fleet machines hold live configs; they come back from the subscription.
  restore: false,
})
  .make({
    init: () => ({
      state: null,
      pending: false,
      machines: [],
      runActive: false,
      switching: null,
      confirmingInstall: null,
    }),
    subscriptions: () => [
      updateStateSubscription("desktop-update-state", (state) =>
        DesktopUpdateSettingsRowsMessage.ReceivedUpdateState({ state }),
      ),
      machinesSubscription("update-machines", (machines) =>
        DesktopUpdateSettingsRowsMessage.ReceivedMachines({ machines }),
      ),
      runSubscription("update-run", (run) =>
        DesktopUpdateSettingsRowsMessage.ChangedRunActive({ active: run !== null }),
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
          return $.evolve({
            confirmingInstall: ConfirmDialog.opened(
              installQuestion(state, messagesFor(locale)),
              null,
            ),
          });
        }
        if (!canCheckForUpdate(state)) return $.model;
        return started.run(CheckForDesktopUpdate.make({ locale }).pipe(Command.map(completed)));
      },
      ConfirmedInstall: ($) =>
        $.evolve({ confirmingInstall: ConfirmDialog.closed, pending: true }).run(
          InstallDesktopUpdate.make({ locale: $.reads.i18n.locale }).pipe(
            Command.map((outcome) =>
              DesktopUpdateSettingsRowsMessage.CompletedUpdateAction({ outcome }),
            ),
          ),
        ),
      CancelledInstall: ($) => $.evolve({ confirmingInstall: ConfirmDialog.closed }),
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
        if (pending || state === null || $.model.runActive) return $.model;
        const locale = $.reads.i18n.locale;
        const appVersion = BUILD_VERSION ?? state.currentVersion;
        const machines = $.model.machines;
        return $.evolve({ pending: true }).run(
          PlanTrackSwitch.make({ locale, channel, state, appVersion }).pipe(
            Command.map((result) => {
              if (result._tag === "Failed") {
                return DesktopUpdateSettingsRowsMessage.FailedTrackSwitch(result);
              }
              const everything = planUpdateEverything({
                machines,
                localUpdateVersion: result.plan.switchesLocal ? result.plan.release.version : null,
                appVersion,
                channelSwitch: result.plan.release,
                m: messagesFor(locale),
              });
              return DesktopUpdateSettingsRowsMessage.PlannedTrackSwitch({
                plan: result.plan,
                restarting: {
                  stopped: everything.restarts
                    .filter((machine) => !machine.continuesThreads)
                    .map((machine) => machine.environmentId),
                  continuing: everything.restarts
                    .filter((machine) => machine.continuesThreads)
                    .map((machine) => machine.environmentId),
                },
              });
            }),
          ),
        );
      },
      ReceivedMachines: ($, { machines }) => $.evolve({ machines }),
      ChangedRunActive: ($, { active }) => $.evolve({ runActive: active }),
      PlannedTrackSwitch: ($, { plan, restarting }) =>
        $.evolve({ pending: false, switching: { plan, running: null, busy: false } }).run(
          CountRunningThreads.make(restarting).pipe(
            Command.map((counts) => DesktopUpdateSettingsRowsMessage.CountedRunningThreads(counts)),
          ),
        ),
      FailedTrackSwitch: ($, { title, reason }) =>
        $.evolve({ pending: false }).send(
          Toast.Owner,
          Toast.add({ id: "desktop-update", variant: "error", title, description: reason }),
        ),
      CountedRunningThreads: ($, counts) =>
        $.evolve({
          switching: (switching) => switching && { ...switching, running: counts },
        }),
      PressedConfirmSwitch: ($) => {
        const switching = $.model.switching;
        if (switching === null || switching.busy) return $.model;
        // Stays open while the feed is checked; the run's own progress takes over after.
        return $.evolve({ switching: { ...switching, busy: true } }).run(
          StartTrackSwitch.make({ locale: $.reads.i18n.locale, plan: switching.plan }).pipe(
            Command.map((failure) =>
              DesktopUpdateSettingsRowsMessage.StartedTrackSwitch({ failure }),
            ),
          ),
        );
      },
      PressedCancelSwitch: ($) =>
        $.model.switching?.busy === true ? $.model : $.evolve({ switching: null }),
      StartedTrackSwitch: ($, { failure }) => {
        const step = $.evolve({ switching: null });
        return failure === null
          ? step
          : step.send(
              Toast.Owner,
              Toast.add({
                id: "desktop-update",
                variant: "error",
                title: failure.title,
                description: failure.description,
              }),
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
      const savedChannel = state?.channel ?? "latest";
      // A switch that failed part way also leaves connected machines on the other track.
      const unswitchedMachines =
        (appOffTrack ? 1 : 0) +
        model.machines.filter(
          (machine) =>
            machine.connected && machine.canMaintain && awaitsTrackSwitch(machine, savedChannel, m),
        ).length;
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
      const update = {
        size: "sm",
        variant: "outline",
        disabled,
        onPress: DesktopUpdateSettingsRowsMessage.PressedUpdateButton(),
      } as const;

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
                    label: m(msg`Copy version ${{ version }}`),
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
              ? Button(h, update).children(buttonLabel)
              : Tooltip.Trigger(h, {
                  key: "update-button",
                  label: tooltip,
                  render: (trigger) =>
                    Button(h, {
                      ...update,
                      focusableWhenDisabled: true,
                      element: trigger(h.button),
                    }).children(buttonLabel),
                }),
          ),
        }),
        state === null
          ? null
          : Settings.Row(h, {
              id: "update-track",
              title: m(msg("Update track")),
              description:
                unswitchedMachines > 0
                  ? h.span.children(
                      m(
                        msg`${plural(
                          { count: unswitchedMachines },
                          {
                            one: gtPart`${{ count: unswitchedMachines }} machine still runs ${{
                              track: channelLabel(
                                state.channel === "nightly" ? "latest" : "nightly",
                                m,
                              ),
                            }}.`,
                            other: gtPart`${{ count: unswitchedMachines }} machines still run ${{
                              track: channelLabel(
                                state.channel === "nightly" ? "latest" : "nightly",
                                m,
                              ),
                            }}.`,
                          },
                        )}`,
                      ),
                      " ",
                      Button(h, {
                        size: "xs",
                        variant: "link",
                        disabled: pending || model.runActive,
                        onPress: DesktopUpdateSettingsRowsMessage.PickedUpdateTrack({
                          channel: state.channel,
                        }),
                      }).children(m(msg("Review"))),
                    )
                  : m(
                      msg(
                        "Switches this app and every connected machine whose database the target release supports.",
                      ),
                    ),
              control: NativeSelect(h, {
                label: m(msg("Update track")),
                value: state.channel as DesktopUpdateChannel,
                size: "sm",
                width: "w-full sm:w-40",
                disabled: pending || model.runActive,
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
        TrackSwitchDialog(h, model, m, BUILD_VERSION ?? state?.currentVersion ?? ""),
        ConfirmDialog.Root(h, {
          key: "confirm-install",
          m,
          state: model.confirmingInstall,
          onConfirm: DesktopUpdateSettingsRowsMessage.ConfirmedInstall(),
          onCancel: DesktopUpdateSettingsRowsMessage.CancelledInstall(),
        }),
      );
    },
  })
  .pipe(Component.provide([...updateCommandLayers, ...everythingCommandLayers]));

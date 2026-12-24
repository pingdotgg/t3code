import * as Command from "effect/ui/Command";
import * as Component from "effect/ui/Component";
import * as Router from "effect/ui/Router";
import * as Subscription from "effect/ui/Subscription";
import * as UiSchema from "effect/ui/UiSchema";
import * as Html from "effect/ui/html/Html";
import {
  AgentFeedbackMode,
  BackgroundActivityProfile,
  type BackgroundActivityOverrides,
} from "@t3tools/contracts/settings";
import { resolveBackgroundActivitySettings } from "@t3tools/shared/backgroundActivitySettings";
import * as Duration from "effect/Duration";
import * as Schema from "effect/Schema";

import { AppRoute } from "../../routes.ts";
import {
  applyDataSettingsPatch,
  DataServerSettings,
  DataSettingsPatch,
  DEFAULT_DATA_SETTINGS,
} from "../../services/SettingsDataApi.ts";
import {
  dataSettingsSubscription,
  PendingPatches,
  settledWrite,
  withPendingPatches,
} from "./dataServerSettings.ts";
import { AGENT_FEEDBACK_MODE_LABELS, InheritanceBadge } from "./DataSettingInheritance.ts";
import { DataStorageCleanup } from "./DataStorageCleanup.ts";
import { Icons } from "../Icons.ts";
import { SettingsSectionProps } from "./SettingsSectionProps.ts";
import { Settings as SettingsIcon } from "lucide";

import {
  Alert,
  Button,
  Dialog,
  LucideIcon,
  NumberField,
  Settings,
  Switch,
  Tooltip,
} from "../../ui/index.ts";
import { msg, plural } from "gt-i18n";
import type { Marked } from "@t3tools/client-runtime/errors";
import { I18n } from "../../i18n/I18n.ts";
import { messagesFor } from "../../i18n/messages.ts";
import { SettingsSelect } from "./DataSelect.ts";
import {
  ENVIRONMENT_WIDE_NOTE,
  EnvironmentRow,
  projectScopeMembers,
  scopedDataSettings,
  scopedWrite,
} from "./DataProjectScope.ts";
import * as SettingsDataApi from "../../services/SettingsDataApi.ts";
import * as ServerSettingsApi from "../../services/ServerSettingsApi.ts";
import * as Stream from "effect/Stream";
import * as Effect from "effect/Effect";

const AGENT_FEEDBACK_MODE_DESCRIPTIONS: Record<AgentFeedbackMode, string> = {
  off: msg("Agents send no feedback to the T3 team."),
  "on-request": msg(
    "When you ask, agents show you a short report about T3 Code and send it to the T3 team if you approve.",
  ),
  auto: msg(
    "Agents also report T3 Code problems they hit on their own, such as a T3 tool that failed.",
  ),
};

export const MaintenanceSettingsModel = Schema.Struct({
  settings: Schema.NullOr(DataServerSettings),
  pendingPatches: PendingPatches,
  error: Schema.NullOr(Schema.String),
  advancedOpen: Schema.Boolean,
  intervalDrafts: Schema.Record(Schema.String, Schema.String),
  /** The environment honors agent feedback; older servers drop the setting. */
  agentFeedbackSupported: Schema.Boolean,
});
export type MaintenanceSettingsModel = typeof MaintenanceSettingsModel.Type;

/** Saves a server settings patch; the page reports a failure in its banner. */
class UpdateDataSettings extends Command.Service<UpdateDataSettings>()(
  "settings/MaintenanceSettings/UpdateDataSettings",
  {
    args: { patch: SettingsDataApi.DataSettingsPatch },
    success: SettingsDataApi.DataServerSettings,
    error: SettingsDataApi.DataError,
    mode: "queue",
  },
) {
  static readonly layer = this.toLayer(
    Effect.gen(function* () {
      const api = yield* SettingsDataApi.SettingsDataApi;
      return ({ patch }) => api.updateSettings(patch);
    }),
  );
}

export const MaintenanceSettingsMessage = UiSchema.TaggedEnum({
  ReceivedSettings: { settings: DataServerSettings },
  FailedSettings: { message: Schema.String },
  ChangedSetting: { patch: DataSettingsPatch },
  RequestedSettingsChangeStorageCleanup: { patch: DataSettingsPatch },
  SucceededUpdateDataSettings: { settings: DataServerSettings },
  FailedUpdateDataSettings: { message: Schema.String },
  PressedViewDiagnostics: {},
  ReceivedAgentFeedbackSupport: { supported: Schema.Boolean },
  ToggledAdvancedBackground: {},
  ClosedAdvancedBackground: {},
  OpenedAdvancedBackground: {},
  SelectedSharedPolicy: { profile: BackgroundActivityProfile },
  CommittedInterval: { key: Schema.String, value: Schema.String },
  ToggledPauseRule: { key: Schema.String },
  PressedResetAdvancedBackground: {},
});
export type MaintenanceSettingsMessage = typeof MaintenanceSettingsMessage.Type;

type ProfileOption = BackgroundActivityProfile | "advanced";

const PROFILE_CHOICES: ReadonlyArray<{ readonly value: ProfileOption; readonly label: Marked }> = [
  { value: "balanced", label: msg("Balanced") },
  { value: "performance", label: msg("Performance") },
  { value: "battery-saver", label: msg("Battery saver") },
  {
    value: "advanced",
    label: msg({ context: "background activity power profile" })`Advanced`,
  },
];

const PROFILE_DESCRIPTIONS: Record<BackgroundActivityProfile, string> = {
  balanced: msg("Pauses probes for idle clients, locked hosts, or low power mode."),
  performance: msg(
    "Allows scoped background probes while any subscribed client remains connected.",
  ),
  "battery-saver": msg("Also pauses background probes when the host or client is on battery."),
};

const PROFILE_LABELS: Record<BackgroundActivityProfile, string> = {
  balanced: msg("Balanced"),
  performance: msg("Performance"),
  "battery-saver": msg("Battery saver"),
};

const INTERVALS = [
  {
    key: "automaticGitFetchInterval",
    title: msg("Git fetch interval"),
    inputLabel: msg("Git fetch interval in seconds"),
    description: msg("Refresh remote branch status in the background."),
    minimum: 0,
    step: 5,
  },
  {
    key: "providerHealthRefreshInterval",
    title: msg("Provider health interval"),
    inputLabel: msg("Provider health interval in seconds"),
    description: msg(
      "Refresh provider availability, versions, and auth state. Model catalog updates follow Provider update checks.",
    ),
    minimum: 0,
    step: 30,
  },
  {
    key: "hostPowerMonitorActiveInterval",
    title: msg("Host power monitor"),
    inputLabel: msg("Active host power interval in seconds"),
    description: msg("Poll host power state while clients are active."),
    minimum: 5,
    step: 5,
  },
  {
    key: "hostPowerMonitorIdleInterval",
    title: msg("Idle host monitor"),
    inputLabel: msg("Idle host power interval in seconds"),
    description: msg("Poll host power state when no foreground client is active."),
    minimum: 5,
    step: 30,
  },
] as const;
type IntervalKey = (typeof INTERVALS)[number]["key"];

const ADVANCED_ROW = "flex flex-col gap-3 px-4 py-3 sm:flex-row sm:items-center sm:justify-between";

const PAUSE_RULES = [
  { key: "pauseWhenHostLocked", label: msg("Pause when host is locked") },
  { key: "pauseWhenHostLowPower", label: msg("Pause on host low power") },
  { key: "pauseWhenClientLowPower", label: msg("Pause on client low power") },
  { key: "pauseWhenOnBattery", label: msg("Pause on battery") },
] as const;
type PauseKey = (typeof PAUSE_RULES)[number]["key"];

/** A custom background policy: the shared preset plus every interval and rule as now resolved. */
function customBackground(
  settings: DataServerSettings,
  change: Partial<BackgroundActivityOverrides> & {
    readonly baseProfile?: BackgroundActivityProfile;
  },
): DataSettingsPatch {
  const resolved = resolveBackgroundActivitySettings(settings.backgroundActivity);
  const { baseProfile, ...overrides } = change;
  return {
    backgroundActivity: {
      schemaVersion: 1,
      profile: "custom",
      baseProfile: baseProfile ?? resolved.profile,
      overrides: {
        automaticGitFetchInterval: resolved.automaticGitFetchInterval,
        providerHealthRefreshInterval: resolved.providerHealthRefreshInterval,
        hostPowerMonitorActiveInterval: resolved.hostPowerMonitorActiveInterval,
        hostPowerMonitorIdleInterval: resolved.hostPowerMonitorIdleInterval,
        pauseWhenHostLocked: resolved.pauseWhenHostLocked,
        pauseWhenHostLowPower: resolved.pauseWhenHostLowPower,
        pauseWhenClientLowPower: resolved.pauseWhenClientLowPower,
        pauseWhenOnBattery: resolved.pauseWhenOnBattery,
        ...overrides,
      },
    },
  };
}

const isIntervalKey = (key: string): key is IntervalKey =>
  INTERVALS.some((entry) => entry.key === key);
const isPauseKey = (key: string): key is PauseKey => PAUSE_RULES.some((entry) => entry.key === key);

function profileOption(settings: DataServerSettings): ProfileOption {
  return settings.backgroundActivity.profile === "custom"
    ? "advanced"
    : settings.backgroundActivity.profile;
}

const saveSettings = (patch: DataSettingsPatch) =>
  UpdateDataSettings.make({ patch }).pipe(
    Command.match({
      onSuccess: (settings) => MaintenanceSettingsMessage.SucceededUpdateDataSettings({ settings }),
      onFailure: (error) =>
        MaintenanceSettingsMessage.FailedUpdateDataSettings({
          message: SettingsDataApi.dataErrorText(error),
        }),
    }),
  );

const withPatch = (model: MaintenanceSettingsModel, patch: DataSettingsPatch) => ({
  ...model,
  error: null,
  settings: model.settings ? applyDataSettingsPatch(model.settings, patch) : null,
  pendingPatches: [...model.pendingPatches, patch],
});

export const MaintenanceSettings = Html.component({
  name: "MaintenanceSettings",
  props: SettingsSectionProps,
  model: MaintenanceSettingsModel,
  message: MaintenanceSettingsMessage,
  reads: { i18n: I18n },
})
  .make({
    init: ($) =>
      $.set({
        settings: null,
        pendingPatches: [],
        error: null,
        advancedOpen: false,
        intervalDrafts: {},
        agentFeedbackSupported: false,
      }),
    update: {
      ReceivedAgentFeedbackSupport: ($, { supported }) =>
        $.evolve({ agentFeedbackSupported: supported }),
      ReceivedSettings: ($, { settings }) =>
        $.evolve({ settings: withPendingPatches(settings, $.model.pendingPatches) }),
      FailedSettings: ($, { message }) =>
        $.evolve({ error: messagesFor($.reads.i18n.locale)(message) }),
      ChangedSetting: ($, { patch }) =>
        Object.keys(patch).length === 0
          ? $.model
          : scopedWrite(
              $.model.settings,
              patch,
              projectScopeMembers($.props),
              (scoped) => $.set(withPatch($.model, scoped)).run(saveSettings(scoped)),
              () => $.evolve({ error: messagesFor($.reads.i18n.locale)(ENVIRONMENT_WIDE_NOTE) }),
            ),
      RequestedSettingsChangeStorageCleanup: ($, { patch }) =>
        scopedWrite(
          $.model.settings,
          patch,
          projectScopeMembers($.props),
          (scoped) => $.set(withPatch($.model, scoped)).run(saveSettings(scoped)),
          () => $.evolve({ error: messagesFor($.reads.i18n.locale)(ENVIRONMENT_WIDE_NOTE) }),
        ),
      SucceededUpdateDataSettings: ($, { settings }) =>
        $.evolve(settledWrite(settings, $.model.pendingPatches)),
      FailedUpdateDataSettings: ($, { message }) =>
        $.evolve({
          error: messagesFor($.reads.i18n.locale)(message),
          pendingPatches: (patches) => patches.slice(1),
        }),
      ToggledAdvancedBackground: ($) => $.evolve({ advancedOpen: (open) => !open }),
      OpenedAdvancedBackground: ($) => $.evolve({ advancedOpen: true }),
      ClosedAdvancedBackground: ($) => $.evolve({ advancedOpen: false }),
      SelectedSharedPolicy: ($, { profile }) => {
        const settings = $.model.settings;
        if (settings === null) return $.model;
        const patch = customBackground(settings, { baseProfile: profile });
        return scopedWrite(
          $.model.settings,
          patch,
          projectScopeMembers($.props),
          (scoped) => $.set(withPatch($.model, scoped)).run(saveSettings(scoped)),
          () => $.evolve({ error: messagesFor($.reads.i18n.locale)(ENVIRONMENT_WIDE_NOTE) }),
        );
      },
      CommittedInterval: ($, { key, value }) => {
        const settings = $.model.settings;
        const { [key]: _committed, ...intervalDrafts } = $.model.intervalDrafts;
        const entry = INTERVALS.find((candidate) => candidate.key === key);
        const seconds = Math.round(Number(value));
        if (
          settings === null ||
          entry === undefined ||
          !isIntervalKey(key) ||
          !Number.isFinite(seconds) ||
          value.trim() === ""
        )
          return $.evolve({ intervalDrafts });
        const patch = customBackground(settings, {
          [key]: Duration.seconds(Math.max(entry.minimum, seconds)),
        });
        return scopedWrite(
          $.model.settings,
          patch,
          projectScopeMembers($.props),
          (scoped) =>
            $.set({ ...withPatch($.model, scoped), intervalDrafts }).run(saveSettings(scoped)),
          () => $.evolve({ error: messagesFor($.reads.i18n.locale)(ENVIRONMENT_WIDE_NOTE) }),
        );
      },
      ToggledPauseRule: ($, { key }) => {
        const settings = $.model.settings;
        if (settings === null || !isPauseKey(key)) return $.model;
        const resolved = resolveBackgroundActivitySettings(settings.backgroundActivity);
        const patch = customBackground(settings, { [key]: !resolved[key] });
        return scopedWrite(
          $.model.settings,
          patch,
          projectScopeMembers($.props),
          (scoped) => $.set(withPatch($.model, scoped)).run(saveSettings(scoped)),
          () => $.evolve({ error: messagesFor($.reads.i18n.locale)(ENVIRONMENT_WIDE_NOTE) }),
        );
      },
      PressedResetAdvancedBackground: ($) => {
        const patch: DataSettingsPatch = {
          backgroundActivity: DEFAULT_DATA_SETTINGS.backgroundActivity,
        };
        return scopedWrite(
          $.model.settings,
          patch,
          projectScopeMembers($.props),
          (scoped) =>
            $.set({ ...withPatch($.model, scoped), intervalDrafts: {} }).run(saveSettings(scoped)),
          () => $.evolve({ error: messagesFor($.reads.i18n.locale)(ENVIRONMENT_WIDE_NOTE) }),
        );
      },
      PressedViewDiagnostics: ($) =>
        $.run(
          Router.push(
            AppRoute,
            AppRoute.SettingsSection({ params: { section: "diagnostics" } }),
          ).pipe(Command.asNoop),
        ),
    },
    subscriptions: () => [
      dataSettingsSubscription<MaintenanceSettingsMessage>(
        (settings) => MaintenanceSettingsMessage.ReceivedSettings({ settings }),
        (message) => MaintenanceSettingsMessage.FailedSettings({ message }),
      ),
      Subscription.make(
        "agent-feedback-support",
        Stream.unwrap(
          Effect.map(ServerSettingsApi.ServerSettingsApi, (api) =>
            api.serverState.pipe(
              Stream.map((state) => state.agentFeedback),
              Stream.changes,
              Stream.map((supported) =>
                MaintenanceSettingsMessage.ReceivedAgentFeedbackSupport({ supported }),
              ),
              Stream.catch(() => Stream.empty),
            ),
          ),
        ),
      ),
    ],
    view: (h, model) => {
      const m = messagesFor(h.reads.i18n.locale);
      const environmentWide = projectScopeMembers(h.props).length > 0;
      const envRow = (options: Parameters<typeof EnvironmentRow<MaintenanceSettingsMessage>>[3]) =>
        EnvironmentRow(h, m, environmentWide, options);
      const settings =
        model.settings && scopedDataSettings(model.settings, projectScopeMembers(h.props));
      const layers = (key: Exclude<keyof DataServerSettings, "projectSettingsOverrides">) =>
        InheritanceBadge(h, m, h.props, model.settings, key);
      if (settings === null) {
        return Settings.Page(h).children(
          model.error ? Alert(h, { variant: "error" }).children(model.error) : null,
          Settings.Section(h, {
            title: m(msg("Updates")),
            children: [
              Settings.SkeletonRows(h, {
                label: m(msg("Loading maintenance settings")),
                controls: ["switch", "switch"],
              }),
            ],
          }),
        );
      }
      const change = (patch: DataSettingsPatch) =>
        MaintenanceSettingsMessage.ChangedSetting({ patch });
      const defaults = DEFAULT_DATA_SETTINGS;
      const option = profileOption(settings);
      const activeProfile: BackgroundActivityProfile =
        settings.backgroundActivity.profile === "custom"
          ? (settings.backgroundActivity.baseProfile ?? "balanced")
          : settings.backgroundActivity.profile;
      const backgroundIsDefault =
        settings.backgroundActivity.profile === defaults.backgroundActivity.profile &&
        settings.backgroundActivity.baseProfile === undefined &&
        Object.keys(settings.backgroundActivity.overrides).length === 0;
      const resolved = resolveBackgroundActivitySettings(settings.backgroundActivity);

      const advancedDialog = () =>
        Dialog.Root(h, {
          key: "background-advanced",
          props: { open: model.advancedOpen },
          // Picking "Advanced" in the profile select opens this dialog, then the select hands
          // focus back to its trigger; that focus move must not close the dialog it just opened.
          onEmit: (event) =>
            event._tag === "RequestedClose" && event.reason !== "focus-out"
              ? MaintenanceSettingsMessage.ClosedAdvancedBackground()
              : undefined,
          view: (dialog) =>
            Dialog.Content(h, dialog, {
              size: "xl",
              resolve: m,
              children: [
                Dialog.Header(h).children(
                  Dialog.Title(h, dialog).children(m(msg("Background Activity"))),
                  Dialog.Description(h, dialog).children(
                    m(
                      msg(
                        "Tune the shared power policy and the background intervals that feed it.",
                      ),
                    ),
                  ),
                ),
                Dialog.Panel(h).children(
                  h.fieldset
                    .class("min-w-0 overflow-hidden rounded-xl border bg-card text-card-foreground")
                    .children(
                      h.div.class(ADVANCED_ROW, "border-b").children(
                        h.div
                          .class("min-w-0 space-y-1")
                          .children(
                            h.div.class("text-sm font-medium").children(m(msg("Shared policy"))),
                            h.p
                              .class("text-xs leading-relaxed text-muted-foreground")
                              .children(
                                m(
                                  msg(
                                    "Controls whether background work may run after a subscribed interval fires.",
                                  ),
                                ),
                              ),
                          ),
                        SettingsSelect(h, {
                          key: "select-2",
                          width: "w-full shrink-0 sm:w-auto",
                          label: m(msg("Shared background policy")),
                          value: resolved.profile,
                          options: PROFILE_CHOICES.filter(
                            (
                              choice,
                            ): choice is {
                              readonly value: BackgroundActivityProfile;
                              readonly label: string;
                            } => choice.value !== "advanced",
                          ).map((choice) => ({ ...choice, label: m(choice.label) })),
                          onChange: (profile) =>
                            MaintenanceSettingsMessage.SelectedSharedPolicy({ profile }),
                        }),
                      ),
                      INTERVALS.map((entry, index) =>
                        h.div
                          .key(entry.key)
                          .class(
                            ADVANCED_ROW,
                            index === 2 || index === 3 ? "border-t" : index === 0 ? "border-b" : "",
                          )
                          .children(
                            h.div
                              .class("min-w-0 space-y-1")
                              .children(
                                h.div.class("text-sm font-medium").children(m(entry.title)),
                                h.p
                                  .class("text-xs leading-relaxed text-muted-foreground")
                                  .children(m(entry.description)),
                              ),
                            h.div.class("flex shrink-0 items-center gap-2").children(
                              NumberField.Root(h, {
                                key: `interval-${entry.key}`,
                                props: {
                                  value: Math.round(Duration.toSeconds(resolved[entry.key])),
                                  min: entry.minimum,
                                  step: entry.step,
                                },
                                onEmit: NumberField.events(h, {
                                  onUpdate: () => undefined,
                                  onCommit: (value) =>
                                    value === null
                                      ? undefined
                                      : MaintenanceSettingsMessage.CommittedInterval({
                                          key: entry.key,
                                          value: String(value),
                                        }),
                                }),
                                view: (numberField) =>
                                  numberField.root(h.div.class("w-28")).children(
                                    NumberField.Group(h, numberField, {
                                      label: m(entry.inputLabel),
                                      size: "sm",
                                      resolve: m,
                                    }),
                                  ),
                              }),
                              h.span
                                .class("text-xs text-muted-foreground")
                                .children(
                                  m(
                                    msg`${plural({ count: Math.round(Duration.toSeconds(resolved[entry.key])) }, { one: "second", other: "seconds" })}`,
                                  ),
                                ),
                            ),
                          ),
                      ),
                      h.div.class("grid gap-0 border-t sm:grid-cols-2").children(
                        PAUSE_RULES.map((rule) =>
                          h.div
                            .key(rule.key)
                            .class(
                              "flex items-center justify-between gap-3 border-b px-4 py-3 last:border-b-0 sm:border-r sm:even:border-r-0 sm:nth-last-2:odd:border-b-0",
                            )
                            .children(
                              h.span.class("text-sm font-medium").children(m(rule.label)),
                              Switch(h, {
                                checked: resolved[rule.key],
                                label: m(rule.label),
                                onToggle: MaintenanceSettingsMessage.ToggledPauseRule({
                                  key: rule.key,
                                }),
                              }),
                            ),
                        ),
                      ),
                    ),
                ),
                Dialog.Footer(h).children(
                  Button(h, {
                    variant: "outline",
                    onPress: MaintenanceSettingsMessage.PressedResetAdvancedBackground(),
                  }).children(m(msg("Reset all"))),
                  Button(h, {
                    onPress: MaintenanceSettingsMessage.ClosedAdvancedBackground(),
                  }).children(m(msg("Done"))),
                ),
              ],
            }),
        });

      return Settings.Page(h).children(
        model.error ? Alert(h, { variant: "error" }).children(model.error) : null,
        advancedDialog(),
        Settings.Section(h, {
          title: m(msg("Updates")),
          id: "updates",
          children: [
            envRow({
              id: "provider-update-checks",
              title: m(msg("Provider update checks")),
              badge: layers("enableProviderUpdateChecks"),
              description: m(
                msg(
                  "Check installed provider CLIs for newer available versions and fetch model catalog updates. When off, new models may not appear.",
                ),
              ),
              reset:
                settings.enableProviderUpdateChecks !== defaults.enableProviderUpdateChecks
                  ? Settings.ResetButton(h, {
                      label: m(msg("Reset provider update checks to default")),
                      onPress: change({
                        enableProviderUpdateChecks: defaults.enableProviderUpdateChecks,
                      }),
                    })
                  : null,
              control: Switch(h, {
                checked: settings.enableProviderUpdateChecks,
                label: m(msg("Check provider versions")),
                onToggle: change({
                  enableProviderUpdateChecks: !settings.enableProviderUpdateChecks,
                }),
              }),
            }),
            Settings.Row(h, {
              id: "continue-threads-after-server-update",
              title: m(msg("Continue threads after restarts")),
              badge: layers("continueThreadsAfterServerUpdate"),
              description: m(
                msg(
                  "Automatically resume interrupted threads after an update, crash, or machine restart on the selected environments.",
                ),
              ),
              reset:
                settings.continueThreadsAfterServerUpdate !==
                defaults.continueThreadsAfterServerUpdate
                  ? Settings.ResetButton(h, {
                      label: m(msg("Reset continue threads after restarts to default")),
                      onPress: change({
                        continueThreadsAfterServerUpdate: defaults.continueThreadsAfterServerUpdate,
                      }),
                    })
                  : null,
              control: Switch(h, {
                checked: settings.continueThreadsAfterServerUpdate,
                label: m(msg("Continue threads after restarts")),
                onToggle: change({
                  continueThreadsAfterServerUpdate: !settings.continueThreadsAfterServerUpdate,
                }),
              }),
            }),
          ],
        }),
        Settings.Section(h, {
          title: m(msg("Background activity")),
          id: "background",
          children: [
            envRow({
              id: "background-activity",
              title: h.span.class("inline-flex items-center gap-1.5").children(
                m(msg("Background activity")),
                Button(h, { variant: "ghost-muted", size: "icon-micro" })
                  .attr("aria-label", m(msg("Background policy details")))
                  .attr(
                    "title",
                    m(
                      msg(
                        "This shared policy gates background work such as Git refreshes and provider health probes after their individual intervals elapse.",
                      ),
                    ),
                  )
                  .children(Icons.info(h, 14)),
              ),
              badge: layers("backgroundActivity"),
              description:
                option === "advanced"
                  ? m(
                      msg`Uses custom intervals. Shared policy: ${{ profile: m(PROFILE_LABELS[activeProfile]) }}.`,
                    )
                  : m(PROFILE_DESCRIPTIONS[activeProfile]),
              reset: backgroundIsDefault
                ? null
                : Settings.ResetButton(h, {
                    label: m(msg("Reset background activity to default")),
                    onPress: change({ backgroundActivity: defaults.backgroundActivity }),
                  }),
              control: [
                SettingsSelect(h, {
                  key: "select-1",
                  width: "w-full sm:w-auto sm:min-w-40",
                  label: m(msg("Background activity profile")),
                  value: option,
                  options: PROFILE_CHOICES.map((choice) => ({ ...choice, label: m(choice.label) })),
                  onChange: (value) =>
                    value === "advanced"
                      ? MaintenanceSettingsMessage.OpenedAdvancedBackground()
                      : change({
                          backgroundActivity: { schemaVersion: 1, profile: value, overrides: {} },
                        }),
                }),
                option === "advanced"
                  ? Tooltip.Trigger(h, {
                      key: "background-activity",
                      label: m(msg("Configure background activity")),
                      render: (trigger) =>
                        Button(h, {
                          element: trigger(h.button),
                          variant: "outline",
                          size: "icon-sm",
                          onPress: MaintenanceSettingsMessage.OpenedAdvancedBackground(),
                        })
                          .attr("aria-label", m(msg("Configure advanced background activity")))
                          .children(LucideIcon(h, SettingsIcon, { size: 16 })),
                    })
                  : null,
              ],
            }),
            envRow({
              id: "keep-awake-while-agents-work",
              title: m(msg("Keep awake while agents work")),
              badge: layers("keepAwakeWhileAgentsWork"),
              description: m(
                msg(
                  "Stop the computer from going to sleep while agents are working, and let it sleep once they finish. Closing a laptop lid still puts it to sleep.",
                ),
              ),
              reset:
                settings.keepAwakeWhileAgentsWork !== defaults.keepAwakeWhileAgentsWork
                  ? Settings.ResetButton(h, {
                      label: m(msg("Reset keep awake while agents work to default")),
                      onPress: change({
                        keepAwakeWhileAgentsWork: defaults.keepAwakeWhileAgentsWork,
                      }),
                    })
                  : null,
              control: Switch(h, {
                checked: settings.keepAwakeWhileAgentsWork,
                label: m(msg("Keep awake while agents work")),
                onToggle: change({ keepAwakeWhileAgentsWork: !settings.keepAwakeWhileAgentsWork }),
              }),
            }),
          ],
        }),
        DataStorageCleanup(h, {
          props: {
            settings,
            environmentLabel: h.props.serverSummary?.environmentLabel ?? "",
            environmentId: h.props.serverSummary?.environmentId ?? null,
          },
          onEmit: {
            RequestedSettingsChange: ({ patch }) =>
              MaintenanceSettingsMessage.RequestedSettingsChangeStorageCleanup({ patch }),
          },
        }),
        Settings.Section(h, {
          title: m(msg("Diagnostics")),
          id: "diagnostics-section",
          children: [
            model.agentFeedbackSupported && !environmentWide
              ? Settings.Row(h, {
                  id: "agent-feedback",
                  title: m(msg("Agent feedback")),
                  badge: layers("agentFeedback"),
                  description: m(AGENT_FEEDBACK_MODE_DESCRIPTIONS[settings.agentFeedback.mode]),
                  control: SettingsSelect(h, {
                    key: "agent-feedback",
                    value: settings.agentFeedback.mode,
                    label: m(msg("Agent feedback")),
                    options: AgentFeedbackMode.literals.map((mode) => ({
                      value: mode,
                      label: m(AGENT_FEEDBACK_MODE_LABELS[mode]),
                    })),
                    onChange: (value) => {
                      const mode = AgentFeedbackMode.literals.find(
                        (candidate) => candidate === value,
                      );
                      return mode ? change({ agentFeedback: { mode } }) : undefined;
                    },
                    width: "w-full sm:w-40",
                  }),
                })
              : null,
            Settings.Row(h, {
              id: "diagnostics",
              title: m(msg("Diagnostics")),
              description: m(msg("Inspect processes, resource use, and logs on this environment.")),
              control: Button(h, {
                variant: "outline",
                size: "sm",
                onPress: MaintenanceSettingsMessage.PressedViewDiagnostics(),
              }).children(m(msg("View diagnostics"))),
            }),
          ],
        }),
      );
    },
  })
  .pipe(Component.provide(UpdateDataSettings.layer));

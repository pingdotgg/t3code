import { msg } from "gt-i18n";
import type { Marked } from "@t3tools/client-runtime/errors";
import type { M } from "gt-i18n";
import {
  DEFAULT_CLIENT_SETTINGS,
  NotificationMode,
  QuitConfirmationMode,
  SidebarProjectSortOrder,
  TimestampFormat,
} from "@t3tools/contracts/settings";
import * as Schema from "effect/Schema";
import { ChartNoAxesColumn, CircleDot, GitPullRequestArrow } from "lucide";
import {
  NAVIGATION_ENTRY_LABELS,
  OPTIONAL_NAVIGATION_ENTRIES,
} from "@t3tools/client-runtime/navigation-entries";

import {
  CoreFormMessage,
  makeCoreSettingsForm,
  setClient,
  setDevice,
  setFold,
  type CoreFormContext,
  type CoreFormH,
} from "./CoreSettingsForm.ts";
import { localeOf, SUPPORTED_LOCALES } from "../../i18n/messages.ts";
import { isElectron } from "../../lib/desktop.ts";
import { settingTitle } from "./CoreSettingsSearch.ts";
import { lastEnabledGroupingMode } from "./projectGroupingMemory.ts";
import { SettingsSelect } from "./DataSelect.ts";
import { PhoneAlertHoldSetting } from "./PhoneAlertHoldSetting.ts";
import { TelemetrySettings } from "./TelemetrySettings.ts";
import { Button, LucideIcon, Menu, Settings, Switch } from "../../ui/index.ts";
import { Icons } from "../Icons.ts";

// Port of GeneralSettingsPanel in apps/web/src/components/settings/SettingsPanels.tsx.

const DEFAULTS = DEFAULT_CLIENT_SETTINGS;
const SYSTEM_LANGUAGE = "system";

const NOTIFICATION_MODE_LABELS: Record<NotificationMode, Marked> = {
  off: msg({ context: "notification setting, no notifications or sound" })`Off`,
  notifications: msg("Notifications only"),
  sound: msg("Sound only"),
  "notifications-and-sound": msg("Notifications with sound"),
};

const SIDEBAR_PROJECT_SORT_ORDER_LABELS: Record<SidebarProjectSortOrder, string> = {
  updated_at: msg("Last user message"),
  created_at: msg("Created at"),
  manual: msg("Manual"),
};

const TIMESTAMP_FORMAT_LABELS: Record<TimestampFormat, string> = {
  locale: msg("System default"),
  "12-hour": msg("12-hour"),
  "24-hour": msg("24-hour"),
};

const QUIT_CONFIRMATION_MODE_LABELS: Record<QuitConfirmationMode, string> = {
  direct: msg("Direct"),
  hold: msg("Hold"),
  "double-click": msg("Double press"),
};

const isNotificationMode = Schema.is(NotificationMode);
const isQuitConfirmationMode = Schema.is(QuitConfirmationMode);
const isSidebarProjectSortOrder = Schema.is(SidebarProjectSortOrder);
const isTimestampFormat = Schema.is(TimestampFormat);

function nativeLanguageName(locale: string): string {
  try {
    const name = new Intl.DisplayNames([locale], { type: "language" }).of(locale) ?? locale;
    return name.slice(0, 1).toLocaleUpperCase(locale) + name.slice(1);
  } catch {
    return locale;
  }
}

function confirmationRow(
  h: CoreFormH,
  m: M,
  options: {
    readonly id: string;
    readonly description: string;
    readonly checked: boolean;
    readonly isDefault: boolean;
    readonly label: string;
    readonly resetLabel: string;
    readonly patch: (value: boolean) => ReturnType<typeof setClient>;
    readonly defaultValue: boolean;
  },
) {
  return Settings.Row(h, {
    id: options.id,
    title: settingTitle(options.id, m),
    description: options.description,
    reset: options.isDefault
      ? null
      : Settings.ResetButton(h, {
          label: options.resetLabel,
          onPress: options.patch(options.defaultValue),
        }),
    control: Switch(h, {
      checked: options.checked,
      label: options.label,
      onToggle: options.patch(!options.checked),
    }),
  });
}

const NAVIGATION_ENTRY_ICONS = {
  pullRequests: GitPullRequestArrow,
  issues: CircleDot,
  usage: ChartNoAxesColumn,
} as const;

/** apps/web's SidebarNavigationSettings: the sidebar links this device shows. */
function navigationEntriesRow(
  h: CoreFormH,
  m: M,
  hidden: CoreFormContext["device"]["hiddenNavigationEntries"],
  open: boolean,
) {
  const visible = OPTIONAL_NAVIGATION_ENTRIES.filter((entry) => !hidden.includes(entry));
  const summary =
    visible.length > 0
      ? new Intl.ListFormat(localeOf(m), { type: "conjunction", style: "narrow" }).format(
          visible.map((entry) => m(NAVIGATION_ENTRY_LABELS[entry])),
        )
      : m(msg("None"));
  return Settings.Row(h, {
    id: "navigation-entries",
    title: settingTitle("navigation-entries", m),
    description: m(
      msg(
        "Choose which links appear in the sidebar. Settings always stays visible. Saved on this device.",
      ),
    ),
    reset:
      hidden.length > 0
        ? Settings.ResetButton(h, {
            label: m(msg("Show all navigation entries")),
            onPress: setDevice({ hiddenNavigationEntries: [] }),
          })
        : null,
    control: Menu.Root(h, {
      key: "navigation-entries",
      props: {
        open,
        items: OPTIONAL_NAVIGATION_ENTRIES.map((entry) => ({
          value: entry,
          label: m(NAVIGATION_ENTRY_LABELS[entry]),
          checked: !hidden.includes(entry),
        })),
        side: "bottom",
        align: "end",
      },
      onEmit: Menu.events(h, {
        onOpen: () => setFold("navigation-entries", true),
        onClose: () => setFold("navigation-entries", false),
        onPick: (value, checked) => {
          const entry = OPTIONAL_NAVIGATION_ENTRIES.find((candidate) => candidate === value);
          if (entry === undefined) return undefined;
          const others = hidden.filter((current) => current !== entry);
          return setDevice({
            hiddenNavigationEntries:
              (checked ?? hidden.includes(entry)) ? others : [...others, entry],
          });
        },
      }),
      view: (menu) =>
        h.div.class("contents").children(
          Button(h, {
            variant: "outline",
            size: "sm",
            align: "between",
            element: menu.trigger({ element: h.button }),
          })
            .attr("aria-label", m(msg`Navigation entries: ${{ views: summary }}`))
            .class("w-full sm:w-auto sm:max-w-80")
            .children(h.span.class("truncate").children(summary), Icons.chevronDown(h, 12)),
          Menu.Popup(h, menu).children(
            OPTIONAL_NAVIGATION_ENTRIES.map((entry) => {
              const label = m(NAVIGATION_ENTRY_LABELS[entry]);
              return Menu.CheckboxItem(h, menu, { value: entry, indicatorPlacement: "end" })
                .key(entry)
                .attr("aria-label", label)
                .children(
                  h.span
                    .class("col-start-1 row-start-1 flex items-center gap-2")
                    .children(
                      LucideIcon(h, NAVIGATION_ENTRY_ICONS[entry], { size: 14 }).attr(
                        "class",
                        "size-3.5 shrink-0 text-muted-foreground",
                      ),
                      h.span.children(label),
                    ),
                );
            }),
          ),
        ),
    }),
  });
}

function GeneralSettingsView(h: CoreFormH, { m, client, device, model, desktop }: CoreFormContext) {
  const languageValue = SUPPORTED_LOCALES.includes(client.language)
    ? client.language
    : SYSTEM_LANGUAGE;
  const grouping = client.sidebarProjectGroupingMode !== "separate";
  const inAppNotifications = client.inAppNotificationsEnabled;
  return [
    Settings.Section(h, {
      id: "notifications",
      title: m(msg("Notifications")),
      children: [
        Settings.Row(h, {
          id: "thread-notifications",
          title: settingTitle("thread-notifications", m),
          description: m(
            msg(
              "System alerts when a thread finishes, fails, or needs input or approval. Applies to this device while T3 Code is open.",
            ),
          ),
          control: SettingsSelect(h, {
            key: "thread-notifications",
            value: client.notificationMode,
            label: m(msg("Thread notifications")),
            options: NotificationMode.literals.map((mode) => ({
              value: mode,
              label: m(NOTIFICATION_MODE_LABELS[mode]),
            })),
            onChange: (value) =>
              isNotificationMode(value)
                ? CoreFormMessage.SelectedNotificationMode({ mode: value })
                : undefined,
            width: "w-full sm:w-56",
          }),
        }),
        Settings.Row(h, {
          id: "notifications-only-when-needed",
          title: settingTitle("notifications-only-when-needed", m),
          description: m(msg("Approvals, questions and failures. Finished turns stay quiet.")),
          control: Switch(h, {
            checked: client.notificationsOnlyWhenNeeded,
            disabled: client.notificationMode === "off",
            label: m(msg("Only when a thread needs you")),
            onToggle: CoreFormMessage.PressedNotificationsOnlyWhenNeeded(),
          }),
        }),
        PhoneAlertHoldSetting(h, { key: "phone-alert-hold" }),
        Settings.Row(h, {
          id: "in-app-notifications",
          title: settingTitle("in-app-notifications", m),
          description: m(
            msg(
              "Show a toast when another thread finishes, fails, or needs input or approval while this app has focus.",
            ),
          ),
          control: Switch(h, {
            checked: inAppNotifications,
            label: m(msg("In-app notifications")),
            onToggle: CoreFormMessage.PressedInAppNotifications(),
          }),
        }),
        desktop
          ? Settings.Row(h, {
              id: "host-request-notifications",
              title: settingTitle("host-request-notifications", m),
              description: m(
                msg(
                  "Show a notification when a machine asks to join. Dismissing or rejecting a request silences new notifications for 24 hours.",
                ),
              ),
              control: Switch(h, {
                checked: client.hostRequestNotificationsEnabled,
                label: m(msg("T3 Connect join requests")),
                onToggle: setClient({
                  hostRequestNotificationsEnabled: !client.hostRequestNotificationsEnabled,
                }),
              }),
            })
          : null,
      ],
    }),
    Settings.Section(h, {
      id: "sidebar",
      title: m(msg("Sidebar")),
      children: [
        navigationEntriesRow(
          h,
          m,
          device.hiddenNavigationEntries,
          model.open["navigation-entries"] === true,
        ),
        Settings.Row(h, {
          id: "project-grouping",
          title: settingTitle("project-grouping", m),
          description: m(msg("Combine matching repositories across environments.")),
          reset:
            client.sidebarProjectGroupingMode !== DEFAULTS.sidebarProjectGroupingMode
              ? Settings.ResetButton(h, {
                  label: m(msg("Reset project grouping to default")),
                  onPress: setClient({
                    sidebarProjectGroupingMode: DEFAULTS.sidebarProjectGroupingMode,
                  }),
                })
              : null,
          control: Switch(h, {
            checked: grouping,
            label: m(msg("Project grouping")),
            onToggle: setClient({
              sidebarProjectGroupingMode: grouping ? "separate" : lastEnabledGroupingMode(),
            }),
          }),
        }),
        Settings.Row(h, {
          id: "project-order",
          title: settingTitle("project-order", m),
          description: m(
            msg("Order of projects in the sidebar project picker and command palette."),
          ),
          reset:
            client.sidebarProjectSortOrder !== DEFAULTS.sidebarProjectSortOrder
              ? Settings.ResetButton(h, {
                  label: m(msg("Reset project order to default")),
                  onPress: setClient({
                    sidebarProjectSortOrder: DEFAULTS.sidebarProjectSortOrder,
                  }),
                })
              : null,
          control: SettingsSelect(h, {
            key: "project-order",
            value: client.sidebarProjectSortOrder,
            label: m(msg("Project order")),
            options: SidebarProjectSortOrder.literals.map((order) => ({
              value: order,
              label: m(SIDEBAR_PROJECT_SORT_ORDER_LABELS[order]),
            })),
            onChange: (value) =>
              isSidebarProjectSortOrder(value)
                ? setClient({ sidebarProjectSortOrder: value })
                : undefined,
            width: "w-full sm:w-auto sm:min-w-44!",
          }),
        }),
        Settings.Row(h, {
          id: "working-shelf",
          title: settingTitle("working-shelf", m),
          description: m(
            msg(
              "Fold working and monitoring threads into a Working section. They return to the top of the inbox when they need you. The boring sidebar has no Working section.",
            ),
          ),
          reset:
            client.sidebarWorkingShelfEnabled !== DEFAULTS.sidebarWorkingShelfEnabled
              ? Settings.ResetButton(h, {
                  label: m(msg("Reset working section to default")),
                  onPress: setClient({
                    sidebarWorkingShelfEnabled: DEFAULTS.sidebarWorkingShelfEnabled,
                  }),
                })
              : null,
          control: Switch(h, {
            checked: client.sidebarWorkingShelfEnabled,
            label: m(msg("Working section")),
            onToggle: setClient({ sidebarWorkingShelfEnabled: !client.sidebarWorkingShelfEnabled }),
          }),
        }),
        Settings.Row(h, {
          id: "boring-sidebar",
          title: settingTitle("boring-sidebar", m),
          description: m(
            msg`Organize threads into project folders, similar to ${{ claudeCode: "Claude Code" }} and ${{ codex: "Codex" }}.`,
          ),
          control: Switch(h, {
            checked: client.boringSidebarEnabled,
            label: m(msg("Boring sidebar (group by project)")),
            onToggle: setClient({ boringSidebarEnabled: !client.boringSidebarEnabled }),
          }),
          children: client.boringSidebarEnabled
            ? [
                h.div.class("mt-2 mb-2 border-l-2 border-border/60 ps-3").children(
                  Settings.Row(h, {
                    id: "boring-sidebar-multiline",
                    title: settingTitle("boring-sidebar-multiline", m),
                    description: m(
                      msg(
                        "Show folder threads on two lines: title on top, Appearance details below.",
                      ),
                    ),
                    control: Switch(h, {
                      checked: client.boringSidebarMultilineRows,
                      label: m(msg("Two-line folder rows")),
                      onToggle: setClient({
                        boringSidebarMultilineRows: !client.boringSidebarMultilineRows,
                      }),
                    }),
                  }),
                ),
              ]
            : [],
        }),
      ],
    }),
    Settings.Section(h, {
      id: "confirmations",
      title: m(msg("Confirmations")),
      children: [
        confirmationRow(h, m, {
          id: "unpin-confirmation",
          description: m(msg("Ask before unpinning a thread from the pinned section.")),
          checked: client.confirmThreadUnpin,
          isDefault: client.confirmThreadUnpin === DEFAULTS.confirmThreadUnpin,
          defaultValue: DEFAULTS.confirmThreadUnpin,
          label: m(msg("Confirm thread unpinning")),
          resetLabel: m(msg("Reset unpin confirmation to default")),
          patch: (confirmThreadUnpin) => setClient({ confirmThreadUnpin }),
        }),
        confirmationRow(h, m, {
          id: "archive-confirmation",
          description: m(
            msg("Require a second click on the inline archive action before a thread is archived."),
          ),
          checked: client.confirmThreadArchive,
          isDefault: client.confirmThreadArchive === DEFAULTS.confirmThreadArchive,
          defaultValue: DEFAULTS.confirmThreadArchive,
          label: m(msg("Confirm thread archiving")),
          resetLabel: m(msg("Reset archive confirmation to default")),
          patch: (confirmThreadArchive) => setClient({ confirmThreadArchive }),
        }),
        confirmationRow(h, m, {
          id: "delete-confirmation",
          description: m(msg("Ask before deleting a thread and its chat history.")),
          checked: client.confirmThreadDelete,
          isDefault: client.confirmThreadDelete === DEFAULTS.confirmThreadDelete,
          defaultValue: DEFAULTS.confirmThreadDelete,
          label: m(msg("Confirm thread deletion")),
          resetLabel: m(msg("Reset delete confirmation to default")),
          patch: (confirmThreadDelete) => setClient({ confirmThreadDelete }),
        }),
        confirmationRow(h, m, {
          id: "terminal-close-confirmation",
          description: m(msg("Ask before closing terminals and stopping their running processes.")),
          checked: client.confirmTerminalClose,
          isDefault: client.confirmTerminalClose === DEFAULTS.confirmTerminalClose,
          defaultValue: DEFAULTS.confirmTerminalClose,
          label: m(msg("Confirm terminal closing")),
          resetLabel: m(msg("Reset terminal close confirmation to default")),
          patch: (confirmTerminalClose) => setClient({ confirmTerminalClose }),
        }),
        isElectron
          ? Settings.Row(h, {
              id: "quit-confirmation",
              title: settingTitle("quit-confirmation", m),
              description: m(msg("Hold mode also quits on two quick presses.")),
              reset:
                client.confirmQuit !== DEFAULTS.confirmQuit
                  ? Settings.ResetButton(h, {
                      label: m(msg("Reset quit shortcut behavior to default")),
                      onPress: setClient({ confirmQuit: DEFAULTS.confirmQuit }),
                    })
                  : null,
              control: SettingsSelect(h, {
                key: "quit-confirmation",
                value: client.confirmQuit,
                label: m(msg("Quit shortcut behavior")),
                options: QuitConfirmationMode.literals.map((mode) => ({
                  value: mode,
                  label: m(QUIT_CONFIRMATION_MODE_LABELS[mode]),
                })),
                onChange: (value) =>
                  isQuitConfirmationMode(value) ? setClient({ confirmQuit: value }) : undefined,
                width: "w-full sm:w-40",
              }),
            })
          : null,
      ],
    }),
    Settings.Section(h, {
      id: "display",
      title: m(msg("Display")),
      children: [
        confirmationRow(h, m, {
          id: "usage-limits-show-used",
          description: m(
            msg(
              "Fill usage limit bars from 0% to 100% used instead of draining the remaining allowance.",
            ),
          ),
          checked: client.usageLimitsShowUsed,
          isDefault: client.usageLimitsShowUsed === DEFAULTS.usageLimitsShowUsed,
          defaultValue: DEFAULTS.usageLimitsShowUsed,
          label: m(msg("Show usage consumed")),
          resetLabel: m(msg("Reset usage limit bar direction to default")),
          patch: (usageLimitsShowUsed) => setClient({ usageLimitsShowUsed }),
        }),
        Settings.Row(h, {
          id: "language",
          title: settingTitle("language", m),
          description: m(msg("System default follows your browser or OS language.")),
          reset:
            client.language !== DEFAULTS.language
              ? Settings.ResetButton(h, {
                  label: m(msg("Reset language to default")),
                  onPress: setClient({ language: DEFAULTS.language }),
                })
              : null,
          control: SettingsSelect(h, {
            key: "language",
            value: languageValue,
            label: m(msg("Language")),
            options: [
              { value: SYSTEM_LANGUAGE, label: m(TIMESTAMP_FORMAT_LABELS.locale) },
              ...SUPPORTED_LOCALES.map((locale) => ({
                value: locale,
                label: nativeLanguageName(locale),
              })),
            ],
            onChange: (value) => (value ? setClient({ language: value }) : undefined),
            width: "w-full sm:w-40",
          }),
        }),
        Settings.Row(h, {
          id: "time-format",
          title: settingTitle("time-format", m),
          description: m(msg("System default follows your browser or OS clock preference.")),
          reset:
            client.timestampFormat !== DEFAULTS.timestampFormat
              ? Settings.ResetButton(h, {
                  label: m(msg("Reset time format to default")),
                  onPress: setClient({ timestampFormat: DEFAULTS.timestampFormat }),
                })
              : null,
          control: SettingsSelect(h, {
            key: "time-format",
            value: client.timestampFormat,
            label: m(msg("Timestamp format")),
            options: TimestampFormat.literals.map((format) => ({
              value: format,
              label: m(TIMESTAMP_FORMAT_LABELS[format]),
            })),
            onChange: (value) =>
              isTimestampFormat(value) ? setClient({ timestampFormat: value }) : undefined,
            width: "w-full sm:w-40",
          }),
        }),
      ],
    }),
    Settings.Section(h, {
      id: "privacy",
      title: m(msg("Privacy & telemetry")),
      children: [TelemetrySettings(h, { key: "telemetry" })],
    }),
  ];
}

export const GeneralSettings = makeCoreSettingsForm({
  name: "GeneralSettings",
  server: false,
  view: GeneralSettingsView,
});

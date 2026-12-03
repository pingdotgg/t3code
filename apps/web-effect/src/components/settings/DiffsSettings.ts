import { msg } from "gt-i18n";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts";

import {
  makeCoreSettingsForm,
  setClient,
  type CoreFormContext,
  type CoreFormH,
} from "./CoreSettingsForm.ts";
import { settingTitle } from "./CoreSettingsSearch.ts";
import { SettingsSelect } from "./DataSelect.ts";
import { Settings, Switch } from "../../ui/index.ts";

// Port of DiffsSettingsPanel in apps/web/src/components/settings/SettingsPanels.tsx.

const DEFAULTS = DEFAULT_CLIENT_SETTINGS;

function DiffColorSwatch(h: CoreFormH, scheme: "red-green" | "blue-orange") {
  const [deletion, addition] =
    scheme === "blue-orange" ? ["#f59e0b", "#3b82f6"] : ["#ef4444", "#22c55e"];
  return h.span
    .attr("aria-hidden", "true")
    .class("flex shrink-0 gap-1")
    .children(
      h.span.class("size-2 rounded-full").style({ backgroundColor: deletion }),
      h.span.class("size-2 rounded-full").style({ backgroundColor: addition }),
    );
}

function DiffsSettingsView(h: CoreFormH, { m, client }: CoreFormContext) {
  return [
    Settings.Section(h, {
      id: "diffs",
      title: m(msg("Diffs")),
      children: [
        Settings.Row(h, {
          id: "diff-layout",
          title: settingTitle("diff-layout", m),
          description: m(
            msg(
              "Show diffs stacked or side by side. The toggle in the diff toolbar changes this too.",
            ),
          ),
          reset:
            client.diffLayout !== DEFAULTS.diffLayout
              ? Settings.ResetButton(h, {
                  label: m(msg("Reset diff layout to default")),
                  onPress: setClient({ diffLayout: DEFAULTS.diffLayout }),
                })
              : null,
          control: SettingsSelect(h, {
            key: "diff-layout",
            value: client.diffLayout,
            label: m(msg("Diff layout")),
            options: [
              { value: "stacked", label: m(msg({ context: "diff layout" })`Stacked`) },
              { value: "split", label: m(msg({ context: "diff layout" })`Split`) },
            ],
            onChange: (value) =>
              value === "stacked" || value === "split"
                ? setClient({ diffLayout: value })
                : undefined,
            width: "w-full sm:w-40",
          }),
        }),
        Settings.Row(h, {
          id: "hide-whitespace-changes",
          title: settingTitle("hide-whitespace-changes", m),
          description: m(
            msg("Set whether the diff panel ignores whitespace-only edits by default."),
          ),
          reset:
            client.diffIgnoreWhitespace !== DEFAULTS.diffIgnoreWhitespace
              ? Settings.ResetButton(h, {
                  label: m(msg("Reset diff whitespace changes to default")),
                  onPress: setClient({ diffIgnoreWhitespace: DEFAULTS.diffIgnoreWhitespace }),
                })
              : null,
          control: Switch(h, {
            checked: client.diffIgnoreWhitespace,
            label: m(msg("Hide whitespace changes by default")),
            onToggle: setClient({ diffIgnoreWhitespace: !client.diffIgnoreWhitespace }),
          }),
        }),
        Settings.Row(h, {
          id: "default-diff-file-state",
          title: settingTitle("default-diff-file-state", m),
          description: m(
            msg(
              "Start with files expanded or collapsed when opening diffs or a pull request's Code tab.",
            ),
          ),
          reset:
            client.diffFilesCollapsed !== DEFAULTS.diffFilesCollapsed
              ? Settings.ResetButton(h, {
                  label: m(msg("Reset default diff file state to default")),
                  onPress: setClient({ diffFilesCollapsed: DEFAULTS.diffFilesCollapsed }),
                })
              : null,
          control: SettingsSelect(h, {
            key: "default-diff-file-state",
            value: client.diffFilesCollapsed ? "collapsed" : "expanded",
            label: m(msg("Default diff file state")),
            options: [
              { value: "expanded", label: m(msg("Expanded")) },
              { value: "collapsed", label: m(msg("Collapsed")) },
            ],
            onChange: (value) =>
              value === "expanded" || value === "collapsed"
                ? setClient({ diffFilesCollapsed: value === "collapsed" })
                : undefined,
            width: "w-full sm:w-40",
          }),
        }),
        Settings.Row(h, {
          id: "diff-color-scheme",
          title: settingTitle("diff-color-scheme", m),
          description: m(
            msg("Choose colors for additions and deletions, including change counts."),
          ),
          reset:
            client.diffColorScheme !== DEFAULTS.diffColorScheme
              ? Settings.ResetButton(h, {
                  label: m(msg("Reset diff colors to default")),
                  onPress: setClient({ diffColorScheme: DEFAULTS.diffColorScheme }),
                })
              : null,
          control: h.div.class("flex w-full items-center gap-2 sm:w-auto").children(
            DiffColorSwatch(h, client.diffColorScheme),
            SettingsSelect(h, {
              key: "diff-color-scheme",
              value: client.diffColorScheme,
              label: m(msg("Diff colors")),
              options: [
                {
                  value: "red-green",
                  label: m(msg("Red & green")),
                  menuLabel: m(msg("Red & green (default)")),
                },
                { value: "blue-orange", label: m(msg("Blue & orange")) },
              ],
              onChange: (value) =>
                value === "red-green" || value === "blue-orange"
                  ? setClient({ diffColorScheme: value })
                  : undefined,
              width: "w-full sm:w-40",
            }),
          ),
        }),
      ],
    }),
    Settings.Section(h, {
      id: "pull-requests",
      title: m(msg("Pull requests")),
      children: [
        Settings.Row(h, {
          id: "proactive-panels",
          title: settingTitle("proactive-panels", m),
          description: m(
            msg(
              "Open linked pull requests first. Otherwise, open Changes for edits to at least 3 files or 50 lines.",
            ),
          ),
          reset:
            client.proactivePanelsEnabled !== DEFAULTS.proactivePanelsEnabled
              ? Settings.ResetButton(h, {
                  label: m(msg("Reset proactive panels to default")),
                  onPress: setClient({ proactivePanelsEnabled: DEFAULTS.proactivePanelsEnabled }),
                })
              : null,
          control: Switch(h, {
            checked: client.proactivePanelsEnabled,
            label: m(msg("Open pull requests and changes panels proactively")),
            onToggle: setClient({ proactivePanelsEnabled: !client.proactivePanelsEnabled }),
          }),
        }),
        Settings.Row(h, {
          id: "pull-request-links-open-in-app",
          title: settingTitle("pull-request-links-open-in-app", m),
          description: m(
            msg(
              "Clicking a pull request link opens it in T3 Code. Turn off to open pull request links like any other link, on your git host.",
            ),
          ),
          reset: client.pullRequestLinksOpenInApp
            ? null
            : Settings.ResetButton(h, {
                label: m(msg("Reset open pull requests in T3 Code to default")),
                onPress: setClient({ pullRequestLinksOpenInApp: true }),
              }),
          control: Switch(h, {
            checked: client.pullRequestLinksOpenInApp,
            label: m(msg("Open pull requests in T3 Code")),
            onToggle: setClient({ pullRequestLinksOpenInApp: !client.pullRequestLinksOpenInApp }),
          }),
        }),
      ],
    }),
  ];
}

export const DiffsSettings = makeCoreSettingsForm({
  name: "DiffsSettings",
  server: false,
  view: DiffsSettingsView,
});

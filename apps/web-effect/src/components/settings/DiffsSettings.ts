import { msg } from "gt-i18n";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts";

import {
  makeCoreSettingsForm,
  setClient,
  type CoreFormContext,
  type CoreFormH,
} from "./CoreSettingsForm.ts";
import { SettingsRow, CoreSelect } from "./CoreSettingsUi.ts";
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
        SettingsRow(h, {
          m,
          id: "diff-layout",
          description: m(
            msg(
              "Show diffs stacked or side by side. The toggle in the diff toolbar changes this too.",
            ),
          ),
          reset:
            client.diffLayout !== DEFAULTS.diffLayout
              ? {
                  label: m(msg("Reset diff layout to default")),
                  onPress: setClient({ diffLayout: DEFAULTS.diffLayout }),
                }
              : null,
          control: CoreSelect(h, {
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
        SettingsRow(h, {
          m,
          id: "hide-whitespace-changes",
          description: m(
            msg("Set whether the diff panel ignores whitespace-only edits by default."),
          ),
          reset:
            client.diffIgnoreWhitespace !== DEFAULTS.diffIgnoreWhitespace
              ? {
                  label: m(msg("Reset diff whitespace changes to default")),
                  onPress: setClient({ diffIgnoreWhitespace: DEFAULTS.diffIgnoreWhitespace }),
                }
              : null,
          control: Switch(h, {
            checked: client.diffIgnoreWhitespace,
            label: m(msg("Hide whitespace changes by default")),
            onToggle: setClient({ diffIgnoreWhitespace: !client.diffIgnoreWhitespace }),
          }),
        }),
        SettingsRow(h, {
          m,
          id: "default-diff-file-state",
          description: m(
            msg(
              "Start with files expanded or collapsed when opening diffs or a pull request's Code tab.",
            ),
          ),
          reset:
            client.diffFilesCollapsed !== DEFAULTS.diffFilesCollapsed
              ? {
                  label: m(msg("Reset default diff file state to default")),
                  onPress: setClient({ diffFilesCollapsed: DEFAULTS.diffFilesCollapsed }),
                }
              : null,
          control: CoreSelect(h, {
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
        SettingsRow(h, {
          m,
          id: "diff-color-scheme",
          description: m(
            msg("Choose colors for additions and deletions, including change counts."),
          ),
          reset:
            client.diffColorScheme !== DEFAULTS.diffColorScheme
              ? {
                  label: m(msg("Reset diff colors to default")),
                  onPress: setClient({ diffColorScheme: DEFAULTS.diffColorScheme }),
                }
              : null,
          control: h.div.class("flex w-full items-center gap-2 sm:w-auto").children(
            DiffColorSwatch(h, client.diffColorScheme),
            CoreSelect(h, {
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
        SettingsRow(h, {
          m,
          id: "proactive-panels",
          description: m(
            msg(
              "Open linked pull requests first. Otherwise, open Changes for edits to at least 3 files or 50 lines.",
            ),
          ),
          reset:
            client.proactivePanelsEnabled !== DEFAULTS.proactivePanelsEnabled
              ? {
                  label: m(msg("Reset proactive panels to default")),
                  onPress: setClient({ proactivePanelsEnabled: DEFAULTS.proactivePanelsEnabled }),
                }
              : null,
          control: Switch(h, {
            checked: client.proactivePanelsEnabled,
            label: m(msg("Open pull requests and changes panels proactively")),
            onToggle: setClient({ proactivePanelsEnabled: !client.proactivePanelsEnabled }),
          }),
        }),
        SettingsRow(h, {
          m,
          id: "pull-request-links-open-in-app",
          description: m(
            msg(
              "Clicking a pull request link opens it in T3 Code. Turn off to open pull request links like any other link, on your git host.",
            ),
          ),
          reset: client.pullRequestLinksOpenInApp
            ? null
            : {
                label: m(msg("Reset open pull requests in T3 Code to default")),
                onPress: setClient({ pullRequestLinksOpenInApp: true }),
              },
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

import { msg } from "gt-i18n";
import type { MFunctionType } from "gt-i18n/types";
import {
  DEFAULT_CLIENT_SETTINGS,
  ScreenReaderAnnouncements,
  ToolCallVisibility,
} from "@t3tools/contracts";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import * as Schema from "effect/Schema";

import { currentPlatform } from "./CoreKeybindingsLogic.ts";
import {
  makeCoreSettingsForm,
  setClient,
  toggleFold,
  type CoreFormContext,
  type CoreFormH,
} from "./CoreSettingsForm.ts";
import { SettingsRow, CoreSelect } from "./CoreSettingsUi.ts";
import { Settings, Switch } from "../../ui/index.ts";

// Port of ChatSettingsPanel in apps/web/src/components/settings/SettingsPanels.tsx.

const TOOL_CALL_VISIBILITY_LABELS: Record<ToolCallVisibility, string> = {
  showAll: msg("Show all"),
  hideSuccessful: msg("Hide successful"),
  hideAll: msg("Hide all"),
  zen: msg("Zen", { $context: "tool call visibility" }),
};

const SCREEN_READER_ANNOUNCEMENTS_LABELS: Record<ScreenReaderAnnouncements, string> = {
  status: msg("Status only"),
  messages: msg("Status and messages"),
  everything: msg("Everything"),
};

const isToolCallVisibility = Schema.is(ToolCallVisibility);
const isScreenReaderAnnouncements = Schema.is(ScreenReaderAnnouncements);
const DEFAULTS = DEFAULT_CLIENT_SETTINGS;

function followUpDescription(m: MFunctionType, sendShortcut: string, modifier: string): string {
  if (sendShortcut === "mod-enter-multiline") {
    return m(
      msg(
        "Queue follow-ups while the agent runs or steer the current run. Press {modifier} + Enter for single-line prompts or {modifier} + Shift + Enter for multiline prompts to do the opposite for one message.",
        { modifier },
      ),
    );
  }
  if (sendShortcut === "mod-enter") {
    return m(
      msg(
        "Queue follow-ups while the agent runs or steer the current run. Press {modifier} + Shift + Enter to do the opposite for one message.",
        { modifier },
      ),
    );
  }
  return m(
    msg(
      "Queue follow-ups while the agent runs or steer the current run. Press {modifier} + Enter to do the opposite for one message.",
      { modifier },
    ),
  );
}

function ChatSettingsView(h: CoreFormH, { m, client, model }: CoreFormContext) {
  const modifier = isMacPlatform(currentPlatform()) ? "⌘" : "Ctrl";
  const sendShortcutOptions = [
    { value: "enter", label: "Enter" },
    {
      value: "mod-enter-multiline",
      label: m(msg("{modifierLabel} + Enter for multiline prompts", { modifierLabel: modifier })),
    },
    {
      value: "mod-enter",
      label: m(msg("{modifierLabel} + Enter always", { modifierLabel: modifier })),
    },
  ] as const;
  return [
    Settings.Section(h, {
      id: "composer",
      title: m(msg("Composer")),
      children: [
        SettingsRow(h, {
          m,
          id: "composer-rich-text",
          description: m(msg("Show formatted Markdown as you type.")),
          reset:
            client.composerRichTextEnabled !== DEFAULTS.composerRichTextEnabled
              ? {
                  label: m(msg("Reset rich text composer to default")),
                  onPress: setClient({
                    composerRichTextEnabled: DEFAULTS.composerRichTextEnabled,
                  }),
                }
              : null,
          control: Switch(h, {
            checked: client.composerRichTextEnabled,
            label: m(msg("Rich text composer")),
            onToggle: setClient({ composerRichTextEnabled: !client.composerRichTextEnabled }),
          }),
        }),
        SettingsRow(h, {
          m,
          id: "send-shortcut",
          description: m(msg("Choose when Enter sends a prompt or inserts a new line")),
          reset:
            client.sendShortcut !== DEFAULTS.sendShortcut
              ? {
                  label: m(msg("Reset send shortcut to default")),
                  onPress: setClient({ sendShortcut: DEFAULTS.sendShortcut }),
                }
              : null,
          control: CoreSelect(h, {
            value: client.sendShortcut,
            label: m(msg("Send shortcut")),
            options: sendShortcutOptions,
            onChange: (value) => {
              const option = sendShortcutOptions.find((candidate) => candidate.value === value);
              return option ? setClient({ sendShortcut: option.value }) : undefined;
            },
            width: "w-auto max-w-full",
          }),
        }),
        Settings.AdvancedFold(h, {
          open: model.open["chat-advanced"] === true,
          onToggle: toggleFold("chat-advanced"),
          children: [
            SettingsRow(h, {
              m,
              id: "skills-in-slash-menu",
              description: m(
                msg(
                  "Also include skills in the / command menu. Skills always appear when you type $.",
                ),
              ),
              reset:
                client.showSkillsInSlashMenu !== DEFAULTS.showSkillsInSlashMenu
                  ? {
                      label: m(msg("Reset skills in slash menu to default")),
                      onPress: setClient({
                        showSkillsInSlashMenu: DEFAULTS.showSkillsInSlashMenu,
                      }),
                    }
                  : null,
              control: Switch(h, {
                checked: client.showSkillsInSlashMenu,
                label: m(msg("Show skills in slash menu")),
                onToggle: setClient({ showSkillsInSlashMenu: !client.showSkillsInSlashMenu }),
              }),
            }),
          ],
        }),
      ],
    }),
    Settings.Section(h, {
      id: "follow-ups",
      title: m(msg("Follow-ups")),
      children: [
        SettingsRow(h, {
          m,
          id: "follow-up-behavior",
          description: followUpDescription(m, client.sendShortcut, modifier),
          reset:
            client.followUpBehavior !== DEFAULTS.followUpBehavior
              ? {
                  label: m(msg("Reset follow-up behavior to default")),
                  onPress: setClient({ followUpBehavior: DEFAULTS.followUpBehavior }),
                }
              : null,
          control: CoreSelect(h, {
            value: client.followUpBehavior,
            label: m(msg("Follow-up behavior")),
            options: [
              { value: "queue", label: m(msg("Queue")) },
              { value: "steer", label: m(msg("Steer")) },
            ],
            onChange: (value) =>
              value === "queue" || value === "steer"
                ? setClient({ followUpBehavior: value })
                : undefined,
            width: "w-auto",
          }),
        }),
      ],
    }),
    Settings.Section(h, {
      id: "side-threads",
      title: m(msg("Subagents and side chats")),
      children: [
        SettingsRow(h, {
          m,
          id: "side-thread-open-target",
          description:
            client.sideThreadOpenTarget === "panel"
              ? m(
                  msg(
                    "Where a click opens a subagent, a side chat, or a thread on a linked environment. {modifier}-click or middle-click opens it in the main view instead.",
                    { modifier },
                  ),
                )
              : m(
                  msg(
                    "Where a click opens a subagent, a side chat, or a thread on a linked environment. {modifier}-click or middle-click opens it in the side panel instead.",
                    { modifier },
                  ),
                ),
          reset:
            client.sideThreadOpenTarget !== DEFAULTS.sideThreadOpenTarget
              ? {
                  label: m(msg("Reset where subagents and side chats open to default")),
                  onPress: setClient({ sideThreadOpenTarget: DEFAULTS.sideThreadOpenTarget }),
                }
              : null,
          control: CoreSelect(h, {
            value: client.sideThreadOpenTarget,
            label: m(msg("Open subagents and side chats in")),
            options: [
              { value: "panel", label: m(msg("Side panel")) },
              { value: "main", label: m(msg("Main view")) },
            ],
            onChange: (value) =>
              value === "panel" || value === "main"
                ? setClient({ sideThreadOpenTarget: value })
                : undefined,
            width: "w-auto",
          }),
        }),
      ],
    }),
    Settings.Section(h, {
      id: "activity",
      title: m(msg("Activity")),
      children: [
        SettingsRow(h, {
          m,
          id: "tool-call-visibility",
          description: m(
            msg(
              "Hide the commands, edits, and searches agents run. Hide successful keeps failures. Zen shows only final answers. Approvals, questions, and errors always show.",
            ),
          ),
          reset:
            client.toolCallVisibility !== DEFAULTS.toolCallVisibility
              ? {
                  label: m(msg("Reset tool calls in chat to default")),
                  onPress: setClient({ toolCallVisibility: DEFAULTS.toolCallVisibility }),
                }
              : null,
          control: CoreSelect(h, {
            value: client.toolCallVisibility,
            label: m(msg("Tool calls in chat")),
            options: ToolCallVisibility.literals.map((value) => ({
              value,
              label: m(TOOL_CALL_VISIBILITY_LABELS[value]),
            })),
            onChange: (value) =>
              isToolCallVisibility(value) ? setClient({ toolCallVisibility: value }) : undefined,
            width: "w-full sm:w-40",
          }),
        }),
      ],
    }),
    Settings.Section(h, {
      id: "screen-reader",
      title: m(msg("Screen reader")),
      children: [
        SettingsRow(h, {
          m,
          id: "screen-reader-announcements",
          description: m(
            msg(
              "What a screen reader hears from the open thread: a turn starting, needing you, and ending. Status and messages adds what the agent writes before its last message. Everything adds each step.",
            ),
          ),
          reset:
            client.screenReaderAnnouncements !== DEFAULTS.screenReaderAnnouncements
              ? {
                  label: m(msg("Reset screen reader announcements to default")),
                  onPress: setClient({
                    screenReaderAnnouncements: DEFAULTS.screenReaderAnnouncements,
                  }),
                }
              : null,
          control: CoreSelect(h, {
            value: client.screenReaderAnnouncements,
            label: m(msg("Screen reader announcements")),
            options: ScreenReaderAnnouncements.literals.map((value) => ({
              value,
              label: m(SCREEN_READER_ANNOUNCEMENTS_LABELS[value]),
            })),
            onChange: (value) =>
              isScreenReaderAnnouncements(value)
                ? setClient({ screenReaderAnnouncements: value })
                : undefined,
            width: "w-full sm:w-48",
          }),
        }),
        SettingsRow(h, {
          m,
          id: "screen-reader-window-title",
          description: m(
            msg(
              "Start the window title with the thread's status, like Needs approval, and its name, so screen readers read them first when you switch apps. Taskbars, shared screens, and time trackers see it too.",
            ),
          ),
          reset:
            client.screenReaderWindowTitle !== DEFAULTS.screenReaderWindowTitle
              ? {
                  label: m(msg("Reset screen reader window title to default")),
                  onPress: setClient({
                    screenReaderWindowTitle: DEFAULTS.screenReaderWindowTitle,
                  }),
                }
              : null,
          control: Switch(h, {
            checked: client.screenReaderWindowTitle,
            label: m(msg("Screen reader window title")),
            onToggle: setClient({ screenReaderWindowTitle: !client.screenReaderWindowTitle }),
          }),
        }),
      ],
    }),
  ];
}

export const ChatSettings = makeCoreSettingsForm({
  name: "ChatSettings",
  server: false,
  view: ChatSettingsView,
});

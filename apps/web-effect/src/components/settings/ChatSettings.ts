import { msg } from "gt-i18n";
import type { Marked } from "@t3tools/client-runtime/errors";
import type { M } from "gt-i18n";
import {
  DEFAULT_CLIENT_SETTINGS,
  ScreenReaderAnnouncements,
  ToolCallVisibility,
} from "@t3tools/contracts/settings";
import { isMacPlatform } from "@t3tools/shared/keybindings";
import * as Schema from "effect/Schema";

import { DEFAULT_CORE_DEVICE_PREFERENCES } from "../../domain/settings/CoreSettingsDomain.ts";
import { currentPlatform } from "./CoreKeybindingsLogic.ts";
import {
  makeCoreSettingsForm,
  setClient,
  setDevice,
  toggleFold,
  type CoreFormContext,
  type CoreFormH,
} from "./CoreSettingsForm.ts";
import { settingTitle } from "./CoreSettingsSearch.ts";
import { SettingsSelect } from "./DataSelect.ts";
import { Settings, Switch } from "../../ui/index.ts";

// Port of ChatSettingsPanel in apps/web/src/components/settings/SettingsPanels.tsx.

const TOOL_CALL_VISIBILITY_LABELS: Record<ToolCallVisibility, Marked> = {
  showAll: msg("Show all"),
  hideSuccessful: msg("Hide successful"),
  hideAll: msg("Hide all"),
  zen: msg({ context: "tool call visibility" })`Zen`,
};

const SCREEN_READER_ANNOUNCEMENTS_LABELS: Record<ScreenReaderAnnouncements, string> = {
  status: msg("Status only"),
  messages: msg("Status and messages"),
  everything: msg("Everything"),
};

const isToolCallVisibility = Schema.is(ToolCallVisibility);
const isScreenReaderAnnouncements = Schema.is(ScreenReaderAnnouncements);
const DEFAULTS = DEFAULT_CLIENT_SETTINGS;

function followUpDescription(m: M, sendShortcut: string, modifier: string): string {
  if (sendShortcut === "mod-enter-multiline") {
    return m(
      msg`Queue follow-ups while the agent runs or steer the current run. Press ${{ modifier }} + Enter for single-line prompts or ${{ modifier }} + Shift + Enter for multiline prompts to do the opposite for one message.`,
    );
  }
  if (sendShortcut === "mod-enter") {
    return m(
      msg`Queue follow-ups while the agent runs or steer the current run. Press ${{ modifier }} + Shift + Enter to do the opposite for one message.`,
    );
  }
  return m(
    msg`Queue follow-ups while the agent runs or steer the current run. Press ${{ modifier }} + Enter to do the opposite for one message.`,
  );
}

function ChatSettingsView(h: CoreFormH, { m, client, device, model }: CoreFormContext) {
  const modifier = isMacPlatform(currentPlatform()) ? "⌘" : "Ctrl";
  const sendShortcutOptions = [
    { value: "enter", label: "Enter" },
    {
      value: "mod-enter-multiline",
      label: m(msg`${{ modifierLabel: modifier }} + Enter for multiline prompts`),
    },
    {
      value: "mod-enter",
      label: m(msg`${{ modifierLabel: modifier }} + Enter always`),
    },
  ] as const;
  return [
    Settings.Section(h, {
      id: "composer",
      title: m(msg("Composer")),
      children: [
        Settings.Row(h, {
          id: "composer-rich-text",
          title: settingTitle("composer-rich-text", m),
          description: m(msg("Show formatted Markdown as you type.")),
          reset:
            client.composerRichTextEnabled !== DEFAULTS.composerRichTextEnabled
              ? Settings.ResetButton(h, {
                  label: m(msg("Reset rich text composer to default")),
                  onPress: setClient({
                    composerRichTextEnabled: DEFAULTS.composerRichTextEnabled,
                  }),
                })
              : null,
          control: Switch(h, {
            checked: client.composerRichTextEnabled,
            label: m(msg("Rich text composer")),
            onToggle: setClient({ composerRichTextEnabled: !client.composerRichTextEnabled }),
          }),
        }),
        Settings.Row(h, {
          id: "send-shortcut",
          title: settingTitle("send-shortcut", m),
          description: m(msg("Choose when Enter sends a prompt or inserts a new line")),
          reset:
            client.sendShortcut !== DEFAULTS.sendShortcut
              ? Settings.ResetButton(h, {
                  label: m(msg("Reset send shortcut to default")),
                  onPress: setClient({ sendShortcut: DEFAULTS.sendShortcut }),
                })
              : null,
          control: SettingsSelect(h, {
            key: "send-shortcut",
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
        Settings.Row(h, {
          id: "resize-image-attachments",
          title: settingTitle("resize-image-attachments", m),
          description: m(
            msg(
              "Scale attached images to at most 2000px on the longest edge. Turn off to keep original dimensions up to 10 MB; some providers reject oversized images in long threads. Saved on this device.",
            ),
          ),
          reset:
            device.resizeImageAttachments !== DEFAULT_CORE_DEVICE_PREFERENCES.resizeImageAttachments
              ? Settings.ResetButton(h, {
                  label: m(msg("Reset image attachment resizing to default")),
                  onPress: setDevice({
                    resizeImageAttachments: DEFAULT_CORE_DEVICE_PREFERENCES.resizeImageAttachments,
                  }),
                })
              : null,
          control: Switch(h, {
            checked: device.resizeImageAttachments,
            label: m(msg("Resize image attachments")),
            onToggle: setDevice({ resizeImageAttachments: !device.resizeImageAttachments }),
          }),
        }),
        Settings.AdvancedFold(h, {
          open: model.open["chat-advanced"] === true,
          onToggle: toggleFold("chat-advanced"),
          children: [
            Settings.Row(h, {
              id: "skills-in-slash-menu",
              title: settingTitle("skills-in-slash-menu", m),
              description: m(
                msg(
                  "Also include skills in the / command menu. Skills always appear when you type $.",
                ),
              ),
              reset:
                client.showSkillsInSlashMenu !== DEFAULTS.showSkillsInSlashMenu
                  ? Settings.ResetButton(h, {
                      label: m(msg("Reset skills in slash menu to default")),
                      onPress: setClient({
                        showSkillsInSlashMenu: DEFAULTS.showSkillsInSlashMenu,
                      }),
                    })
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
        Settings.Row(h, {
          id: "follow-up-behavior",
          title: settingTitle("follow-up-behavior", m),
          description: followUpDescription(m, client.sendShortcut, modifier),
          reset:
            client.followUpBehavior !== DEFAULTS.followUpBehavior
              ? Settings.ResetButton(h, {
                  label: m(msg("Reset follow-up behavior to default")),
                  onPress: setClient({ followUpBehavior: DEFAULTS.followUpBehavior }),
                })
              : null,
          control: SettingsSelect(h, {
            key: "follow-up-behavior",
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
      id: "file-links",
      title: m(msg("File links")),
      children: [
        Settings.Row(h, {
          id: "file-link-open-target",
          title: settingTitle("file-link-open-target", m),
          description: m(
            msg(
              "Where a click on a file in the chat opens it. The dialog leaves the side panel as it is.",
            ),
          ),
          reset:
            client.fileLinkOpenTarget !== DEFAULTS.fileLinkOpenTarget
              ? Settings.ResetButton(h, {
                  label: m(msg("Reset where file links open to default")),
                  onPress: setClient({ fileLinkOpenTarget: DEFAULTS.fileLinkOpenTarget }),
                })
              : null,
          control: SettingsSelect(h, {
            key: "file-link-open-target",
            value: client.fileLinkOpenTarget,
            label: m(msg("Open file links in")),
            options: [
              { value: "dialog", label: m(msg("Dialog")) },
              { value: "panel", label: m(msg("Side panel")) },
            ],
            onChange: (value) =>
              value === "dialog" || value === "panel"
                ? setClient({ fileLinkOpenTarget: value })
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
        Settings.Row(h, {
          id: "side-thread-open-target",
          title: settingTitle("side-thread-open-target", m),
          description:
            client.sideThreadOpenTarget === "panel"
              ? m(
                  msg`Where a click opens a subagent, a side chat, or a thread on a linked environment. ${{ modifier }}-click or middle-click opens it in the main view instead.`,
                )
              : m(
                  msg`Where a click opens a subagent, a side chat, or a thread on a linked environment. ${{ modifier }}-click or middle-click opens it in the side panel instead.`,
                ),
          reset:
            client.sideThreadOpenTarget !== DEFAULTS.sideThreadOpenTarget
              ? Settings.ResetButton(h, {
                  label: m(msg("Reset where subagents and side chats open to default")),
                  onPress: setClient({ sideThreadOpenTarget: DEFAULTS.sideThreadOpenTarget }),
                })
              : null,
          control: SettingsSelect(h, {
            key: "side-thread-open-target",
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
      id: "opening-threads",
      title: m(msg("Opening threads")),
      children: [
        Settings.Row(h, {
          id: "open-threads-at-last-user-message",
          title: settingTitle("open-threads-at-last-user-message", m),
          description: m(
            msg(
              "Show your last message at the top with the reply below it, instead of jumping to the end.",
            ),
          ),
          reset:
            client.openThreadsAtLastUserMessage !== DEFAULTS.openThreadsAtLastUserMessage
              ? Settings.ResetButton(h, {
                  label: m(msg("Reset open threads at your last message to default")),
                  onPress: setClient({
                    openThreadsAtLastUserMessage: DEFAULTS.openThreadsAtLastUserMessage,
                  }),
                })
              : null,
          control: Switch(h, {
            checked: client.openThreadsAtLastUserMessage,
            label: m(msg("Open threads at your last message")),
            onToggle: setClient({
              openThreadsAtLastUserMessage: !client.openThreadsAtLastUserMessage,
            }),
          }),
        }),
      ],
    }),
    Settings.Section(h, {
      id: "activity",
      title: m(msg("Activity")),
      children: [
        Settings.Row(h, {
          id: "tool-call-visibility",
          title: settingTitle("tool-call-visibility", m),
          description: m(
            msg(
              "Hide the commands, edits, and searches agents run. Hide successful keeps failures. Zen shows only final answers. Approvals, questions, and errors always show.",
            ),
          ),
          reset:
            client.toolCallVisibility !== DEFAULTS.toolCallVisibility
              ? Settings.ResetButton(h, {
                  label: m(msg("Reset tool calls in chat to default")),
                  onPress: setClient({ toolCallVisibility: DEFAULTS.toolCallVisibility }),
                })
              : null,
          control: SettingsSelect(h, {
            key: "tool-call-visibility",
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
        Settings.Row(h, {
          id: "screen-reader-announcements",
          title: settingTitle("screen-reader-announcements", m),
          description: m(
            msg(
              "What a screen reader hears from the open thread: a turn starting, needing you, and ending. Status and messages adds what the agent writes before its last message. Everything adds each step.",
            ),
          ),
          reset:
            client.screenReaderAnnouncements !== DEFAULTS.screenReaderAnnouncements
              ? Settings.ResetButton(h, {
                  label: m(msg("Reset screen reader announcements to default")),
                  onPress: setClient({
                    screenReaderAnnouncements: DEFAULTS.screenReaderAnnouncements,
                  }),
                })
              : null,
          control: SettingsSelect(h, {
            key: "screen-reader-announcements",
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
        Settings.Row(h, {
          id: "screen-reader-window-title",
          title: settingTitle("screen-reader-window-title", m),
          description: m(
            msg(
              "Start the window title with the thread's status, like Needs approval, and its name, so screen readers read them first when you switch apps. Taskbars, shared screens, and time trackers see it too.",
            ),
          ),
          reset:
            client.screenReaderWindowTitle !== DEFAULTS.screenReaderWindowTitle
              ? Settings.ResetButton(h, {
                  label: m(msg("Reset screen reader window title to default")),
                  onPress: setClient({
                    screenReaderWindowTitle: DEFAULTS.screenReaderWindowTitle,
                  }),
                })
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
  foldTargets: [["chat-advanced", ["skills-in-slash-menu"]]],
  view: ChatSettingsView,
});

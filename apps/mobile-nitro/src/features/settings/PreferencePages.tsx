import { useAtomValue } from "@effect/atom-react";
import { nativeLanguageName, SYSTEM_LANGUAGE } from "@t3tools/client-runtime/locales";
import { TIMESTAMP_FORMAT_LABELS } from "@t3tools/client-runtime/clock-format";
import {
  HOME_PROJECT_SORT_ORDER_LABELS,
  HomeProjectSortOrder,
} from "@t3tools/client-runtime/state/home-project-scopes";
import { type SidebarProjectGroupingMode, TimestampFormat } from "@t3tools/contracts/settings";
import * as Schema from "effect/Schema";
import { PROJECT_GROUPING_MODE_LABELS } from "@t3tools/client-runtime/state/project-grouping";
import type { ScreenReaderAnnouncements } from "@t3tools/contracts/settings";
import { msg, type Msg } from "gt-i18n";
import { Platform } from "nitro-ui-core";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";

import { SUPPORTED_LOCALES, useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import {
  preferencesAtom,
  preferencesLoadedAtom,
  savePreferences,
} from "../../state/preferences.ts";
import type { ComposerEnterBehavior, FollowUpBehavior } from "../../state/preferences.logic.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { openCommandPalette } from "../keyboard/CommandPalette.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { ActionRow, ChoiceRow, Note, SettingsPage, ToggleRow, ValueRow } from "./controls.tsx";

const isTimestampFormat = Schema.is(TimestampFormat);
const isHomeProjectSortOrder = Schema.is(HomeProjectSortOrder);

const ENTER_BEHAVIOR_OPTIONS: ReadonlyArray<{
  readonly behavior: ComposerEnterBehavior;
  readonly title: string | Msg;
  readonly description: string | Msg;
}> = [
  {
    behavior: "send",
    title: msg("Send message"),
    description:
      Platform.OS === "android"
        ? msg`${{ returnKey: "Enter" }} sends the message. ${{ shiftReturn: "Shift-Enter" }} inserts a new line.`
        : msg`${{ returnKey: "Return" }} sends the message. ${{ shiftReturn: "Shift-Return" }} inserts a new line.`,
  },
  {
    behavior: "send-single-line",
    title: msg("Send single-line messages"),
    description:
      Platform.OS === "android"
        ? msg`After a line break, ${{ sendKeys: "Ctrl-Enter" }} sends.`
        : msg`After a line break, ${{ sendKeys: "Command-Return" }} sends.`,
  },
  {
    behavior: "newline",
    title: msg("Insert new line"),
    description:
      Platform.OS === "android"
        ? msg`${{ returnKey: "Enter" }} inserts a new line. ${{ sendKeys: "Ctrl-Enter" }} sends the message.`
        : msg`${{ returnKey: "Return" }} inserts a new line. ${{ sendKeys: "Command-Return" }} sends the message.`,
  },
];

/** apps/mobile's Keyboard page. The composer reads `composerEnterBehavior` from preferences. */
export function KeyboardScreen() {
  const m = useMessages();
  const preferences = useAtomValue(preferencesAtom);
  return (
    <SettingsPage>
      <GroupedSection title={m(msg("Return key"))}>
        {ENTER_BEHAVIOR_OPTIONS.map((option) => (
          <ChoiceRow
            key={option.behavior}
            title={m(option.title)}
            description={m(option.description)}
            selected={preferences.composerEnterBehavior === option.behavior}
            onPress={() => void savePreferences({ composerEnterBehavior: option.behavior })}
          />
        ))}
      </GroupedSection>
      <Note>{m(msg("Applies to the composer when a hardware keyboard is connected."))}</Note>
      <GroupedSection title={m(msg("Shortcuts"))}>
        <ActionRow
          icon="command"
          title={m(msg("Open command palette"))}
          onPress={() => openCommandPalette()}
        />
        <GroupedRow title={m(msg("Command palette"))} detail="⌘K" />
        <GroupedRow title={m(msg("New thread"))} detail="⌘N" />
        <GroupedRow title={m(msg("Back"))} detail="⌘[" />
        <GroupedRow title={m(msg("Jump to thread"))} detail="⌘1–9" />
        <GroupedRow title={m(msg("Open files"))} detail="⇧⌘F" />
        <GroupedRow title={m(msg("Open terminal"))} detail="⇧⌘T" />
        <GroupedRow title={m(msg("Review changes"))} detail="⇧⌘R" />
        <GroupedRow title={m(msg("Copy PR link or thread"))} detail="⇧⌘C" />
        <GroupedRow title={m(msg("Next machine"))} detail="⇧⌘H" />
      </GroupedSection>
    </SettingsPage>
  );
}

const GROUPING_OPTIONS: ReadonlyArray<{
  readonly mode: SidebarProjectGroupingMode;
  readonly description: string;
}> = [
  {
    mode: "repository",
    description: msg("Matching repositories appear as one project."),
  },
  {
    mode: "repository_path",
    description: msg("Keep monorepo paths separate."),
  },
  {
    mode: "separate",
    description: msg("Show every workspace as its own project."),
  },
];

export function GeneralScreen() {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const preferences = useAtomValue(preferencesAtom);
  return (
    <SettingsPage>
      <GroupedSection>
        <GroupedRow
          icon="globe"
          title={m(msg("Language"))}
          detail={
            SUPPORTED_LOCALES.includes(preferences.language)
              ? nativeLanguageName(preferences.language)
              : m(msg("System default"))
          }
          chevron
          onPress={() => navigation.navigate("Language")}
        />
      </GroupedSection>
      <GroupedSection>
        <ValueRow
          label={m(msg("Time format"))}
          value={m(TIMESTAMP_FORMAT_LABELS[preferences.timestampFormat])}
          chevron="down"
          menu={
            <MenuOverlay
              accessibilityTitle={m(msg("Time format"))}
              items={TimestampFormat.literals.map((id) => ({
                id,
                title: m(TIMESTAMP_FORMAT_LABELS[id]),
                group: "timestampFormat",
                on: id === preferences.timestampFormat,
              }))}
              onSelect={(id) => {
                if (isTimestampFormat(id)) void savePreferences({ timestampFormat: id });
              }}
            />
          }
        />
      </GroupedSection>
      <GroupedSection
        title={m(msg("Project grouping"))}
        footer={m(msg("Used by Settings → Projects."))}
      >
        {GROUPING_OPTIONS.map((option) => (
          <ChoiceRow
            key={option.mode}
            title={m(PROJECT_GROUPING_MODE_LABELS[option.mode])}
            description={m(option.description)}
            selected={preferences.projectGroupingMode === option.mode}
            onPress={() => void savePreferences({ projectGroupingMode: option.mode })}
          />
        ))}
      </GroupedSection>
      <GroupedSection>
        <ValueRow
          label={m(msg("Project order"))}
          value={m(HOME_PROJECT_SORT_ORDER_LABELS[preferences.projectSortOrder])}
          chevron="down"
          menu={
            <MenuOverlay
              accessibilityTitle={m(msg("Project order"))}
              items={HomeProjectSortOrder.literals.map((id) => ({
                id,
                title: m(HOME_PROJECT_SORT_ORDER_LABELS[id]),
                group: "projectSortOrder",
                on: id === preferences.projectSortOrder,
              }))}
              onSelect={(id) => {
                if (isHomeProjectSortOrder(id)) void savePreferences({ projectSortOrder: id });
              }}
            />
          }
        />
      </GroupedSection>
      <GroupedSection title={m(msg("Confirmations"))}>
        <ToggleRow
          title={m(msg("Unpin thread"))}
          value={preferences.confirmThreadUnpin}
          onChange={(confirmThreadUnpin) => void savePreferences({ confirmThreadUnpin })}
        />
        <ToggleRow
          title={m(msg("Archive thread"))}
          value={preferences.confirmThreadArchive}
          onChange={(confirmThreadArchive) => void savePreferences({ confirmThreadArchive })}
        />
        <ToggleRow
          title={m(msg("Delete thread"))}
          value={preferences.confirmThreadDelete}
          onChange={(confirmThreadDelete) => void savePreferences({ confirmThreadDelete })}
        />
        <ToggleRow
          title={m(msg("Close terminal"))}
          value={preferences.confirmTerminalClose}
          onChange={(confirmTerminalClose) => void savePreferences({ confirmTerminalClose })}
        />
      </GroupedSection>
      <GroupedSection
        title={m(msg("Sidebar"))}
        footer={m(
          msg(
            "Fold working and monitoring threads into a Working section. They return to the top of the list when they need you. While this is on, active threads are ordered by time and cannot be moved.",
          ),
        )}
      >
        <ToggleRow
          title={m(msg("Working section"))}
          value={preferences.workingShelfEnabled}
          onChange={(workingShelfEnabled) => void savePreferences({ workingShelfEnabled })}
        />
      </GroupedSection>
      <GroupedSection title={m(msg("New threads"))}>
        <ToggleRow
          title={m(msg("Use last project"))}
          description={m(msg("Start new threads in the last project you used on this device."))}
          value={preferences.useLastProjectForNewThreads}
          onChange={(useLastProjectForNewThreads) =>
            void savePreferences({ useLastProjectForNewThreads })
          }
        />
      </GroupedSection>
    </SettingsPage>
  );
}

/** apps/mobile's language picker; "System default" follows the device's language order. */
export function LanguageScreen() {
  const m = useMessages();
  const preferences = useAtomValue(preferencesAtom);
  const options = [
    { language: SYSTEM_LANGUAGE, label: m(msg("System default")) },
    ...SUPPORTED_LOCALES.map((locale) => ({ language: locale, label: nativeLanguageName(locale) })),
  ];
  return (
    <SettingsPage>
      <GroupedSection>
        {options.map((option) => (
          <ChoiceRow
            key={option.language}
            title={option.label}
            selected={preferences.language === option.language}
            onPress={() => void savePreferences({ language: option.language })}
          />
        ))}
      </GroupedSection>
    </SettingsPage>
  );
}

const FOLLOW_UP_OPTIONS: ReadonlyArray<{
  readonly behavior: FollowUpBehavior;
  readonly title: string | Msg;
  readonly description: string | Msg;
}> = [
  {
    behavior: "queue",
    title: msg({ context: "verb, follow-up behavior" })`Queue`,
    description: msg("Your message waits and runs after the current turn finishes."),
  },
  {
    behavior: "steer",
    title: msg({ context: "verb, follow-up behavior" })`Steer`,
    description: msg("Your message reaches the agent right away, changing what it is working on."),
  },
];

const SCREEN_READER_OPTIONS: ReadonlyArray<{
  readonly level: ScreenReaderAnnouncements;
  readonly title: string;
}> = [
  { level: "status", title: msg("Status only") },
  { level: "messages", title: msg("Status and messages") },
  { level: "everything", title: msg("Everything") },
];

export function ChatScreen() {
  const m = useMessages();
  const preferences = useAtomValue(preferencesAtom);
  const preferencesLoaded = useAtomValue(preferencesLoadedAtom);
  return (
    <SettingsPage>
      <GroupedSection title={m(msg("While the agent is running"))}>
        {FOLLOW_UP_OPTIONS.map((option) => (
          <ChoiceRow
            key={option.behavior}
            title={m(option.title)}
            description={m(option.description)}
            selected={preferences.followUpBehavior === option.behavior}
            onPress={() => void savePreferences({ followUpBehavior: option.behavior })}
          />
        ))}
      </GroupedSection>
      <Note>
        {m(msg("Long-press on send, which uses the other option once, is not available yet."))}
      </Note>
      <GroupedSection title={m(msg("Opening threads"))}>
        <ToggleRow
          title={m(msg("Open threads at your last message"))}
          description={m(
            msg(
              "Show your last message at the top with the reply below it, instead of jumping to the end.",
            ),
          )}
          value={preferences.openThreadsAtLastUserMessage}
          disabled={!preferencesLoaded}
          onChange={(openThreadsAtLastUserMessage) =>
            void savePreferences({ openThreadsAtLastUserMessage })
          }
        />
      </GroupedSection>
      <GroupedSection
        title={m(msg("Slash menu"))}
        footer={m(msg`Skills always appear when you type ${{ trigger: "$" }}.`)}
      >
        <ToggleRow
          title={m(msg("Show skills"))}
          value={preferences.showSkillsInSlashMenu}
          disabled={!preferencesLoaded}
          onChange={(showSkillsInSlashMenu) => void savePreferences({ showSkillsInSlashMenu })}
        />
      </GroupedSection>
      <GroupedSection title={m(msg("Attachments"))}>
        <ToggleRow
          title={m(msg("Resize image attachments"))}
          description={m(
            msg(
              "Scale attached images to at most 2000px on the longest edge. Turn off to keep original dimensions up to 10 MB; some providers reject oversized images in long threads.",
            ),
          )}
          value={preferences.resizeImageAttachments}
          disabled={!preferencesLoaded}
          onChange={(resizeImageAttachments) => void savePreferences({ resizeImageAttachments })}
        />
      </GroupedSection>
      <GroupedSection
        title={m(msg("Screen reader"))}
        footer={m(
          msg(
            "Status says when a turn starts, needs you, or ends. Everything also reads each step.",
          ),
        )}
      >
        {SCREEN_READER_OPTIONS.map((option) => (
          <ChoiceRow
            key={option.level}
            title={m(option.title)}
            selected={preferences.screenReaderAnnouncements === option.level}
            onPress={() => void savePreferences({ screenReaderAnnouncements: option.level })}
          />
        ))}
      </GroupedSection>
      <GroupedSection title={m(msg({ context: "settings section for haptic feedback" })`Feedback`)}>
        <ToggleRow
          title={m(msg("Streaming haptics"))}
          description={m(msg("Vibrate while replies stream in."))}
          value={preferences.streamingHapticsEnabled}
          disabled={!preferencesLoaded}
          onChange={(streamingHapticsEnabled) => void savePreferences({ streamingHapticsEnabled })}
        />
      </GroupedSection>
    </SettingsPage>
  );
}

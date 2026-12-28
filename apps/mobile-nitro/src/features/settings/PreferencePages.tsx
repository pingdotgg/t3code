import { useAtomValue } from "@effect/atom-react";
import { nativeLanguageName, SYSTEM_LANGUAGE } from "@t3tools/client-runtime/locales";
import { TIMESTAMP_FORMAT_LABELS } from "@t3tools/client-runtime/clock-format";
import {
  HOME_PROJECT_SORT_ORDER_LABELS,
  HomeProjectSortOrder,
} from "@t3tools/client-runtime/state/home-project-scopes";
import { SidebarProjectGroupingMode, TimestampFormat } from "@t3tools/contracts/settings";
import * as Schema from "effect/Schema";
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
import {
  ActionRow,
  ChoiceMenuRow,
  ChoiceRow,
  SettingsPage,
  ToggleRow,
  ValueRow,
} from "./controls.tsx";

const isGroupingMode = Schema.is(SidebarProjectGroupingMode);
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
        ? msg`${{ shiftReturn: "Shift-Enter" }} adds a line.`
        : msg`${{ shiftReturn: "Shift-Return" }} adds a line.`,
  },
  {
    behavior: "send-single-line",
    title: msg("Send if one line"),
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
        ? msg`${{ sendKeys: "Ctrl-Enter" }} sends.`
        : msg`${{ sendKeys: "Command-Return" }} sends.`,
  },
];

/** apps/mobile's Keyboard page. The composer reads `composerEnterBehavior` from preferences. */
export function KeyboardScreen() {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const preferences = useAtomValue(preferencesAtom);
  return (
    <SettingsPage>
      <GroupedSection
        footer={m(msg("Applies to the composer when a hardware keyboard is connected."))}
      >
        <ChoiceMenuRow
          label={m(msg("Return key"))}
          options={ENTER_BEHAVIOR_OPTIONS.map(({ behavior, ...option }) => ({
            id: behavior,
            ...option,
          }))}
          selected={preferences.composerEnterBehavior}
          onSelect={(composerEnterBehavior) => void savePreferences({ composerEnterBehavior })}
        />
      </GroupedSection>
      <GroupedSection title={m(msg("Shortcuts"))}>
        <ActionRow
          icon="command"
          title={m(msg("Open command palette"))}
          onPress={() => openCommandPalette()}
        />
        <GroupedRow
          icon="keyboard"
          title={m(msg("Keyboard shortcuts"))}
          chevron
          onPress={() => navigation.navigate("KeyboardShortcuts")}
        />
      </GroupedSection>
    </SettingsPage>
  );
}

const GROUPING_OPTIONS: Record<
  SidebarProjectGroupingMode,
  { readonly title: string; readonly description: string }
> = {
  repository: {
    title: msg("Repository"),
    description: msg("Matching repositories appear as one project."),
  },
  repository_path: {
    title: msg("Repository path"),
    description: msg("Keep monorepo paths separate."),
  },
  separate: {
    title: msg("Separate"),
    description: msg("Show every workspace as its own project."),
  },
};

export function GeneralScreen() {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const preferences = useAtomValue(preferencesAtom);
  return (
    <SettingsPage>
      <GroupedSection separated>
        <ValueRow
          label={m(msg("Language"))}
          value={
            SUPPORTED_LOCALES.includes(preferences.language)
              ? nativeLanguageName(preferences.language)
              : m(msg("System default"))
          }
          chevron="right"
          onPress={() => navigation.navigate("Language")}
        />
        <ValueRow
          label={m(msg("Time format"))}
          value={m(TIMESTAMP_FORMAT_LABELS[preferences.timestampFormat])}
          chevron="menu"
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
      <GroupedSection separated title={m(msg("Projects"))}>
        <ValueRow
          label={m(msg("Project grouping"))}
          value={m(GROUPING_OPTIONS[preferences.projectGroupingMode].title)}
          chevron="menu"
          menu={
            <MenuOverlay
              accessibilityTitle={m(msg("Project grouping"))}
              items={SidebarProjectGroupingMode.literals.map((id) => ({
                id,
                title: m(GROUPING_OPTIONS[id].title),
                subtitle: m(GROUPING_OPTIONS[id].description),
                group: "projectGroupingMode",
                on: id === preferences.projectGroupingMode,
              }))}
              onSelect={(id) => {
                if (isGroupingMode(id)) void savePreferences({ projectGroupingMode: id });
              }}
            />
          }
        />
        <ValueRow
          label={m(msg("Project order"))}
          value={m(HOME_PROJECT_SORT_ORDER_LABELS[preferences.projectSortOrder])}
          chevron="menu"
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
      <GroupedSection separated title={m(msg("Confirmations"))}>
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
          msg("Folds running threads away until they need you. Active threads can’t be moved."),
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
      <GroupedSection separated>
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
    description: msg("Runs after the current turn."),
  },
  {
    behavior: "steer",
    title: msg({ context: "verb, follow-up behavior" })`Steer`,
    description: msg("Reaches the agent right away."),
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
      <GroupedSection
        title={m(msg("While the agent is running"))}
        footer={m(
          msg`Long-press send to use the other option once, or hold ${{ modifier: Platform.OS === "android" ? "Ctrl" : "Command" }} on a keyboard.`,
        )}
      >
        <ChoiceMenuRow
          label={m(msg("Your messages"))}
          options={FOLLOW_UP_OPTIONS.map(({ behavior, ...option }) => ({
            id: behavior,
            ...option,
          }))}
          selected={preferences.followUpBehavior}
          disabled={!preferencesLoaded}
          onSelect={(followUpBehavior) => void savePreferences({ followUpBehavior })}
        />
      </GroupedSection>
      <GroupedSection title={m(msg("Opening threads"))}>
        <ToggleRow
          title={m(msg("Open at your last message"))}
          description={m(msg("Instead of the end of the thread."))}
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
          title={m(msg("Resize images to 2000px"))}
          description={m(msg("Some providers reject large ones."))}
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
        <ValueRow
          label={m(msg("Announce"))}
          value={m(
            SCREEN_READER_OPTIONS.find(
              ({ level }) => level === preferences.screenReaderAnnouncements,
            )?.title ?? "",
          )}
          chevron="menu"
          disabled={!preferencesLoaded}
          menu={
            <MenuOverlay
              accessibilityTitle={m(msg("Announce"))}
              items={SCREEN_READER_OPTIONS.map(({ level, title }) => ({
                id: level,
                title: m(title),
                group: "",
                on: level === preferences.screenReaderAnnouncements,
              }))}
              onSelect={(id) => {
                const option = SCREEN_READER_OPTIONS.find(({ level }) => level === id);
                if (option) void savePreferences({ screenReaderAnnouncements: option.level });
              }}
            />
          }
        />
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

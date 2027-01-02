import { useAtomValue } from "@effect/atom-react";
import { nativeLanguageName, SYSTEM_LANGUAGE } from "@t3tools/client-runtime/locales";
import { TIMESTAMP_FORMAT_LABELS } from "@t3tools/client-runtime/clock-format";
import {
  HOME_PROJECT_SORT_ORDER_LABELS,
  HomeProjectSortOrder,
} from "@t3tools/client-runtime/state/home-project-scopes";
import { type SidebarProjectGroupingMode, TimestampFormat } from "@t3tools/contracts/settings";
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
import {
  ActionRow,
  ChoiceMenuRow,
  ChoiceRow,
  Note,
  SettingsPage,
  ToggleRow,
  ValueRow,
} from "./controls.tsx";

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
        <GroupedRow title={m(msg("Command palette"))} detail="⌘K" />
        <GroupedRow title={m(msg("New thread"))} detail="⌘N" />
        <GroupedRow title={m(msg("Back"))} detail="⌘[" />
        <GroupedRow title={m(msg("Jump to thread"))} detail="⌘1–9" />
        <GroupedRow title={m(msg("Open files"))} detail="⇧⌘F" />
        <GroupedRow title={m(msg("Open terminal"))} detail="⇧⌘T" />
        <GroupedRow title={m(msg("Review changes"))} detail="⇧⌘R" />
        <GroupedRow title={m(msg("Copy PR link or thread"))} detail="⇧⌘C" />
        <GroupedRow title={m(msg("Next machine"))} detail="⇧⌘H" />
        <GroupedRow title={m(msg("Arrange threads"))} detail="⌥⌘O" />
      </GroupedSection>
    </SettingsPage>
  );
}

const GROUPING_OPTIONS: ReadonlyArray<{
  readonly mode: SidebarProjectGroupingMode;
  readonly title: string;
  readonly description: string;
}> = [
  {
    mode: "repository",
    title: msg("Repository"),
    description: msg("Matching repositories appear as one project."),
  },
  {
    mode: "repository_path",
    title: msg("Repository path"),
    description: msg("Keep monorepo paths separate."),
  },
  {
    mode: "separate",
    title: msg("Separate"),
    description: msg("Show every workspace as its own project."),
  },
];

/** A client enum's choices for a menu row. */
const choices = <Id extends string>(ids: ReadonlyArray<Id>, labels: Readonly<Record<Id, string>>) =>
  ids.map((id) => ({ id, title: labels[id] }));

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
        <ChoiceMenuRow
          label={m(msg("Time format"))}
          options={choices(TimestampFormat.literals, TIMESTAMP_FORMAT_LABELS)}
          selected={preferences.timestampFormat}
          onSelect={(timestampFormat) => void savePreferences({ timestampFormat })}
        />
      </GroupedSection>
      <GroupedSection separated title={m(msg("Projects"))}>
        <ChoiceMenuRow
          label={m(msg("Project grouping"))}
          options={GROUPING_OPTIONS.map(({ mode, ...option }) => ({ id: mode, ...option }))}
          selected={preferences.projectGroupingMode}
          onSelect={(projectGroupingMode) => void savePreferences({ projectGroupingMode })}
        />
        <ChoiceMenuRow
          label={m(msg("Project order"))}
          options={choices(HomeProjectSortOrder.literals, HOME_PROJECT_SORT_ORDER_LABELS)}
          selected={preferences.projectSortOrder}
          onSelect={(projectSortOrder) => void savePreferences({ projectSortOrder })}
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
      <GroupedSection
        footer={m(
          msg`Organize threads into project folders, similar to ${{ claudeCode: "Claude Code" }} and ${{ codex: "Codex" }}.`,
        )}
      >
        <ToggleRow
          title={m(msg("Boring sidebar"))}
          value={preferences.boringSidebarEnabled}
          onChange={(boringSidebarEnabled) => void savePreferences({ boringSidebarEnabled })}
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
    description: msg("Your message waits and runs after the current turn finishes."),
  },
  {
    behavior: "steer",
    title: msg({ context: "verb, follow-up behavior" })`Steer`,
    description: msg("Your message reaches the agent right away, changing what it is working on."),
  },
];

export function ChatScreen() {
  const m = useMessages();
  const preferences = useAtomValue(preferencesAtom);
  const preferencesLoaded = useAtomValue(preferencesLoadedAtom);
  return (
    <SettingsPage>
      <GroupedSection title={m(msg("While the agent is running"))}>
        <ChoiceMenuRow
          label={m(msg("Your messages"))}
          options={FOLLOW_UP_OPTIONS.map(({ behavior, ...option }) => ({
            id: behavior,
            ...option,
          }))}
          selected={preferences.followUpBehavior}
          onSelect={(followUpBehavior) => void savePreferences({ followUpBehavior })}
        />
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

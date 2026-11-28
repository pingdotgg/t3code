import { useAtomValue } from "@effect/atom-react";
import type { SidebarProjectGroupingMode } from "@t3tools/contracts";

import { preferencesAtom, savePreferences } from "../../state/preferences.ts";
import type { ComposerEnterBehavior, FollowUpBehavior } from "../../state/preferences.logic.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { ChoiceRow, Note, SettingsPage } from "./controls.tsx";

const ENTER_BEHAVIOR_OPTIONS: ReadonlyArray<{
  readonly behavior: ComposerEnterBehavior;
  readonly title: string;
  readonly description: string;
}> = [
  {
    behavior: "send",
    title: "Send message",
    description: "Return sends the message. Shift-Return inserts a new line.",
  },
  {
    behavior: "newline",
    title: "Insert new line",
    description: "Return inserts a new line. Command-Return sends the message.",
  },
];

/** apps/mobile's Keyboard page. The composer reads `composerEnterBehavior` from preferences. */
export function KeyboardScreen() {
  const preferences = useAtomValue(preferencesAtom);
  return (
    <SettingsPage>
      <GroupedSection title="Return key">
        {ENTER_BEHAVIOR_OPTIONS.map((option) => (
          <ChoiceRow
            key={option.behavior}
            title={option.title}
            description={option.description}
            selected={preferences.composerEnterBehavior === option.behavior}
            onPress={() => void savePreferences({ composerEnterBehavior: option.behavior })}
          />
        ))}
      </GroupedSection>
      <Note>Applies to the composer when a hardware keyboard is connected.</Note>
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
    title: "Group by repository",
    description: "Matching repositories appear as one project.",
  },
  {
    mode: "repository_path",
    title: "Group by repository path",
    description: "Keep monorepo paths separate.",
  },
  {
    mode: "separate",
    title: "Keep separate",
    description: "Show every workspace as its own project.",
  },
];

export function GeneralScreen() {
  const preferences = useAtomValue(preferencesAtom);
  return (
    <SettingsPage>
      <GroupedSection
        title="Language"
        footer="The trial is English only; it does not load the RN app's translations."
      >
        <GroupedRow icon="globe" title="Language" detail="English" />
      </GroupedSection>
      <GroupedSection title="Project grouping" footer="Used by Settings → Projects.">
        {GROUPING_OPTIONS.map((option) => (
          <ChoiceRow
            key={option.mode}
            title={option.title}
            description={option.description}
            selected={preferences.projectGroupingMode === option.mode}
            onPress={() => void savePreferences({ projectGroupingMode: option.mode })}
          />
        ))}
      </GroupedSection>
    </SettingsPage>
  );
}

const FOLLOW_UP_OPTIONS: ReadonlyArray<{
  readonly behavior: FollowUpBehavior;
  readonly title: string;
  readonly description: string;
}> = [
  {
    behavior: "queue",
    title: "Queue",
    description: "Your message waits and runs after the current turn finishes.",
  },
  {
    behavior: "steer",
    title: "Steer",
    description: "Your message reaches the agent right away, changing what it is working on.",
  },
];

export function ChatScreen() {
  const preferences = useAtomValue(preferencesAtom);
  return (
    <SettingsPage>
      <GroupedSection title="While the agent is running">
        {FOLLOW_UP_OPTIONS.map((option) => (
          <ChoiceRow
            key={option.behavior}
            title={option.title}
            description={option.description}
            selected={preferences.followUpBehavior === option.behavior}
            onPress={() => void savePreferences({ followUpBehavior: option.behavior })}
          />
        ))}
      </GroupedSection>
      <Note>
        The RN app's long-press on send, which uses the other option once, is not in the trial yet.
      </Note>
    </SettingsPage>
  );
}

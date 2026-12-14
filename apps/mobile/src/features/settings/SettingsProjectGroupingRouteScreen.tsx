import { msg, useGT, useMessages } from "gt-react-native";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { useAtomValue } from "@effect/atom-react";
import type { SidebarProjectGroupingMode } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SettingsScreen } from "./components/SettingsScreen";
import {
  mobileProjectGroupingModePatch,
  resolveMobileProjectGroupingSettings,
} from "../../state/project-grouping";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { ListChoiceRow as SettingsChoiceRow } from "../../components/ui/ListChoiceRow";
import { SettingsSection } from "./components/SettingsSection";
import { LanguageSettingsSection } from "./SettingsLanguageRouteScreen";
import { NewThreadSettingsSection, WorkingSectionRow } from "./ThreadSettingsSections";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { useUiTranslation } from "../../lib/useUiTranslation";

const GROUPING_OPTIONS: ReadonlyArray<{
  readonly mode: SidebarProjectGroupingMode;
  readonly label: string;
  readonly description: string;
}> = [
  {
    mode: "repository",
    label: msg("Group by repository"),
    description: msg("Matching repositories appear as one project."),
  },
  {
    mode: "repository_path",
    label: msg("Group by repository path"),
    description: msg("Keep monorepo paths separate."),
  },
  {
    mode: "separate",
    label: msg("Keep separate"),
    description: msg("Show every workspace as its own project."),
  },
];

export function SettingsProjectGroupingRouteScreen() {
  const t = useUiTranslation();
  const gt = useGT();
  const m = useMessages();
  const insets = useSafeAreaInsets();
  const preferencesResult = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const preferencesReady = AsyncResult.isSuccess(preferencesResult) && !preferencesResult.waiting;
  const selectedMode = AsyncResult.isSuccess(preferencesResult)
    ? resolveMobileProjectGroupingSettings(preferencesResult.value).sidebarProjectGroupingMode
    : null;
  const boringSidebarEnabled =
    AsyncResult.isSuccess(preferencesResult) &&
    preferencesResult.value.boringSidebarEnabled === true;
  const boringSidebarMultilineRows =
    !AsyncResult.isSuccess(preferencesResult) ||
    preferencesResult.value.boringSidebarMultilineRows !== false;

  return (
    <SettingsScreen title={t("General")}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-3 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <LanguageSettingsSection />
        <SettingsSection title={gt`Project grouping`}>
          {GROUPING_OPTIONS.map((option, index) => (
            <SettingsChoiceRow
              key={option.mode}
              label={m(option.label)}
              description={m(option.description)}
              selected={selectedMode === option.mode}
              separated={index > 0}
              disabled={!preferencesReady}
              onPress={() => {
                void savePreferences(mobileProjectGroupingModePatch(option.mode));
              }}
            />
          ))}
        </SettingsSection>
        <SettingsSection title={gt`Sidebar`}>
          <SettingsSwitchRow
            icon="folder"
            label={gt`Group threads into project folders`}
            subtitle={gt`Pinned threads stay on top, and Snoozed and Settled stay below the folders.`}
            value={boringSidebarEnabled}
            disabled={!preferencesReady}
            onValueChange={(value) => {
              void savePreferences({ boringSidebarEnabled: value });
            }}
          />
          {boringSidebarEnabled ? (
            <SettingsSwitchRow
              icon="text.alignleft"
              label={gt`Use Thread rows layout in folders`}
              subtitle={gt`Show folder threads with the items you arrange in Thread rows instead of a single line.`}
              value={boringSidebarMultilineRows}
              disabled={!preferencesReady}
              onValueChange={(value) => {
                void savePreferences({ boringSidebarMultilineRows: value });
              }}
            />
          ) : null}
          <WorkingSectionRow disabled={!preferencesReady} />
        </SettingsSection>
        <NewThreadSettingsSection />
      </ScrollView>
    </SettingsScreen>
  );
}

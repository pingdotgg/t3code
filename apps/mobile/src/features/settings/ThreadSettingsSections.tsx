import { part, plural, useGT } from "gt-react-native";
import { SettingSwitch } from "./components/SettingSwitch";
import { SettingsSelectRow } from "./components/SettingsSelectRow";
import { AutoSettleDaysField } from "./components/AutoSettleDaysField";
import { useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { View } from "react-native";

import { autoSettleDays } from "@t3tools/client-runtime/setting-switch";
import { AppText as Text } from "../../components/ui/AppText";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { PullRequestGlyph } from "../pull-requests/pullRequestGlyphs";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import type { ScopedSettings } from "./useScopedSettingsTargets";

/** Usage-limit and auto-settle rows of the Threads page, which also resets their overrides. */
export function AutoSettleSettingsRows({ page }: { readonly page: ScopedSettings }) {
  const gt = useGT();
  const { targets } = page;
  const { days, onEverywhere } = autoSettleDays(targets, page);
  // An older environment would settle these threads anyway.
  const offersKeepPullRequests =
    targets.some(({ settings }) => settings.sidebarAutoSettleAfterDays !== null) &&
    targets.every(
      ({ environment }) =>
        environment.serverConfig.environment.capabilities.threadAutoSettlementScope === true,
    );

  return (
    <View className="gap-6">
      {page.projectSelected ? null : (
        <SettingsSection
          separated
          title={gt`Usage limits`}
          footer={gt`Snoozed threads continue only if resuming is on. You can cancel a resume in its thread.`}
        >
          <SettingSwitch
            page={page}
            setting="autoResumeLimitedThreads"
            icon="clock"
            label={gt`Resume threads`}
            description={gt`When their limits reset`}
          />
          <SettingSwitch
            page={page}
            setting="snoozeLimitedThreads"
            icon="alarm"
            label={gt`Snooze threads`}
            description={gt`Until their limits reset`}
          />
        </SettingsSection>
      )}
      <SettingsSection separated title={gt`Auto-settle`}>
        <SettingSwitch
          page={page}
          setting="sidebarAutoSettleOnMerge"
          icon={PullRequestGlyph.merged}
          label={gt`Merged threads`}
          description={gt`When the pull request merges`}
        />
        <SettingSwitch
          page={page}
          setting="sidebarAutoSettleAfterDays"
          isOn={(settings) => settings.sidebarAutoSettleAfterDays !== null}
          patch={(on) => ({ sidebarAutoSettleAfterDays: on ? days : null })}
          icon="clock"
          label={gt`Inactive threads`}
          description={gt`After days without activity`}
        />
        {onEverywhere ? <InactiveDaysRow page={page} /> : null}
        {offersKeepPullRequests ? (
          <SettingSwitch
            page={page}
            setting="sidebarAutoSettleKeepPullRequests"
            icon={PullRequestGlyph.pullRequest}
            label={gt`Keep threads with a PR`}
            description={gt`Until it merges or closes`}
          />
        ) : null}
      </SettingsSection>
    </View>
  );
}

function InactiveDaysRow({ page }: { readonly page: ScopedSettings }) {
  const gt = useGT();
  const { days, inUse, disabled } = autoSettleDays(page.targets, page);
  const write = (value: number) => void page.write({ sidebarAutoSettleAfterDays: value });
  if (inUse.length > 1) {
    return (
      <SettingsSelectRow
        indented
        label={gt`Inactive days`}
        value={gt`Mixed`}
        actions={
          disabled
            ? []
            : inUse.map((count) => ({
                id: String(count),
                title: gt`${plural(
                  { count },
                  { one: part`${{ count }} day`, other: part`${{ count }} days` },
                )}`,
              }))
        }
        onSelect={(id) => write(Number(id))}
      />
    );
  }
  return (
    <View className="min-h-14 flex-row items-center gap-3 px-4 py-3">
      <View className="size-6" />
      <Text textRole="body" className="flex-1 text-foreground">
        {gt`Inactive days`}
      </Text>
      <AutoSettleDaysField value={days} disabled={disabled} onValueChange={write} />
    </View>
  );
}

export function WorkingSectionSettings() {
  const gt = useGT();
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const preferences = useAtomValue(mobilePreferencesAtom);
  const workingShelfEnabled =
    AsyncResult.isSuccess(preferences) && preferences.value.workingShelfEnabled !== false;

  return (
    <SettingsSection
      title={gt`Sidebar`}
      footer={gt`Folds running threads away until they need you. Active threads can’t be moved.`}
    >
      <SettingsSwitchRow
        icon="bolt.circle"
        label={gt`Working section`}
        value={workingShelfEnabled}
        onValueChange={(value) => {
          void savePreferences({ workingShelfEnabled: value });
        }}
      />
    </SettingsSection>
  );
}

export function NewThreadSettingsSection() {
  const gt = useGT();
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const preferences = useAtomValue(mobilePreferencesAtom);
  const useLastProject =
    AsyncResult.isSuccess(preferences) && preferences.value.useLastProjectForNewThreads !== false;

  return (
    <SettingsSection title={gt`New threads`}>
      <SettingsSwitchRow
        icon="square.and.pencil"
        label={gt`Use last project`}
        value={useLastProject}
        onValueChange={(value) => {
          void savePreferences({ useLastProjectForNewThreads: value });
        }}
      />
    </SettingsSection>
  );
}

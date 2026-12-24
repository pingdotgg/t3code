import { part, plural, useGT } from "gt-react-native";
import { SettingSwitch, type SettingsPageWrites, usePicked } from "./components/SettingSwitch";
import { SettingsSelectRow } from "./components/SettingsSelectRow";
import { AutoSettleDaysField } from "./components/AutoSettleDaysField";
import { useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { View } from "react-native";

import { autoSettleDays } from "@t3tools/client-runtime/setting-switch";
import { supportsSharedSettingsSync } from "@t3tools/client-runtime/state/shared-settings";
import { AppText as Text } from "../../components/ui/AppText";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { PullRequestGlyph } from "../pull-requests/pullRequestGlyphs";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { useSettingsEnvironmentFilter } from "./settings-environment-filter";
import { resolveMobileSettingsTargets } from "./settings-scoped-server";

/**
 * Usage-limit and auto-settle rows. The Threads page owns their writes, so they share its queue
 * with the page's other project overrides, and their project override reset.
 */
export function AutoSettleSettingsRows({ page }: { readonly page: SettingsPageWrites }) {
  const gt = useGT();
  const { selectedTargets } = useSettingsEnvironmentFilter();
  const targets = resolveMobileSettingsTargets(
    selectedTargets.filter(supportsSharedSettingsSync),
    page.checkouts,
  );
  if (targets.length === 0) return null;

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
            targets={targets}
            setting="autoResumeLimitedThreads"
            icon="clock"
            label={gt`Resume threads`}
            description={gt`When their limits reset`}
          />
          <SettingSwitch
            page={page}
            targets={targets}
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
          targets={targets}
          setting="sidebarAutoSettleOnMerge"
          icon={PullRequestGlyph.merged}
          label={gt`Merged threads`}
          description={gt`When the pull request merges`}
        />
        <SettingSwitch
          page={page}
          targets={targets}
          setting="sidebarAutoSettleAfterDays"
          isOn={(settings) => settings.sidebarAutoSettleAfterDays !== null}
          patch={(on) => ({ sidebarAutoSettleAfterDays: on ? days : null })}
          icon="clock"
          label={gt`Inactive threads`}
          description={gt`After days without activity`}
        />
        {onEverywhere ? <InactiveDaysRow page={page} targets={targets} /> : null}
        {offersKeepPullRequests ? (
          <SettingSwitch
            page={page}
            targets={targets}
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

function InactiveDaysRow({
  page,
  targets,
}: {
  readonly page: SettingsPageWrites;
  readonly targets: SettingsPageWrites["targets"];
}) {
  const gt = useGT();
  const { days, inUse, disabled } = autoSettleDays(targets, page);
  const { picked, pick } = usePicked<number>(page, (value) =>
    inUse.every((count) => count === value),
  );
  const write = (value: number) => pick(value, { sidebarAutoSettleAfterDays: value });
  const locked = disabled || page.saving;
  if (picked === null && inUse.length > 1) {
    return (
      <SettingsSelectRow
        indented
        label={gt`Inactive days`}
        value={gt`Mixed`}
        actions={
          locked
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
      <AutoSettleDaysField value={picked ?? days} disabled={locked} onValueChange={write} />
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

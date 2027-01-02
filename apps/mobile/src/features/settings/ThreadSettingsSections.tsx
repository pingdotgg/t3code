import { part, plural, T, useGT, useMessages } from "gt-react-native";
import { AutoSettleDaysField } from "./components/AutoSettleDaysField";
import { useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type { ComponentProps } from "react";
import { View } from "react-native";

import { autoSettleDays } from "@t3tools/client-runtime/setting-switch";
import { AppText as Text } from "../../components/ui/AppText";
import type { ScopedSwitchRow } from "../../components/ui/ScopedSwitchRow";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { PullRequestGlyph } from "../pull-requests/pullRequestGlyphs";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { SettingsSelectRow } from "./components/SettingsSelectRow";
import { SettingSwitch } from "./components/SettingSwitch";
import type { ScopedSettings } from "./useScopedSettingsTargets";

/** Usage-limit and auto-settle rows of the Threads page, which also resets their overrides. */
export function AutoSettleSettingsRows({ page }: { readonly page: ScopedSettings }) {
  const gt = useGT();
  const { availability, projectSelected, targets } = page;
  if (targets.length === 0) return null;
  const { days, inUse, onEverywhere } = autoSettleDays(
    availability(["sidebarAutoSettleAfterDays"]).targets,
  );
  // An older environment would settle these threads anyway.
  const offersKeepPullRequests =
    inUse.length > 0 &&
    targets.every(
      ({ environment }) =>
        environment.serverConfig.environment.capabilities.threadAutoSettlementScope === true,
    );
  const switchRow = (
    setting:
      | "autoResumeLimitedThreads"
      | "snoozeLimitedThreads"
      | "sidebarAutoSettleOnMerge"
      | "sidebarAutoSettleKeepPullRequests",
    icon: ComponentProps<typeof ScopedSwitchRow>["icon"],
    label: string,
    description: string,
  ) => (
    <SettingSwitch
      page={page}
      setting={setting}
      icon={icon}
      label={label}
      description={description}
    />
  );

  return (
    <View className="gap-6">
      {!projectSelected ? (
        <SettingsSection
          separated
          title={gt`Usage limits`}
          footer={gt`Snoozed threads continue only if resuming is on. You can cancel a resume in its thread.`}
        >
          {switchRow(
            "autoResumeLimitedThreads",
            "clock",
            gt`Resume threads`,
            gt`When their limits reset`,
          )}
          {switchRow(
            "snoozeLimitedThreads",
            "alarm",
            gt`Snooze threads`,
            gt`Until their limits reset`,
          )}
        </SettingsSection>
      ) : null}
      <SettingsSection separated title={gt`Auto-settle`}>
        {switchRow(
          "sidebarAutoSettleOnMerge",
          PullRequestGlyph.merged,
          gt`Merged threads`,
          gt`When the pull request merges`,
        )}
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
        {offersKeepPullRequests
          ? switchRow(
              "sidebarAutoSettleKeepPullRequests",
              PullRequestGlyph.pullRequest,
              gt`Keep threads with a PR`,
              gt`Until it merges or closes`,
            )
          : null}
      </SettingsSection>
    </View>
  );
}

/** The count of inactive days, or a menu of the counts in use while they differ. */
function InactiveDaysRow({ page }: { readonly page: ScopedSettings }) {
  const gt = useGT();
  const m = useMessages();
  const { targets, disabled, note } = page.availability(["sidebarAutoSettleAfterDays"]);
  const { days, inUse } = autoSettleDays(targets);
  const write = (value: number) => void page.write({ sidebarAutoSettleAfterDays: value });
  if (inUse.length > 1) {
    return (
      <SettingsSelectRow
        indented
        label={gt`Inactive days`}
        value={gt({ context: "values differ across targets" })`Mixed`}
        description={note}
        disabled={disabled}
        actions={inUse.map(({ count, setOn }) => ({
          id: String(count),
          title: gt`${plural(
            { count },
            { one: part`${{ count }} day`, other: part`${{ count }} days` },
          )}`,
          subtitle: m(setOn),
        }))}
        onSelect={(id) => write(Number(id))}
      />
    );
  }
  return (
    // As tall as the menu row it takes turns with, so picking a count moves nothing.
    <View className="min-h-18 flex-row items-center gap-3 px-4 py-1">
      <View className="size-6" />
      <View className="min-w-0 flex-1 gap-1">
        <Text textRole="body" className="text-foreground">
          {gt`Inactive days`}
        </Text>
        {note === undefined ? null : (
          <Text textRole="footnote" className="text-foreground-muted" numberOfLines={1}>
            {note}
          </Text>
        )}
      </View>
      <AutoSettleDaysField value={days} disabled={disabled} onValueChange={write} />
    </View>
  );
}

export function SidebarSettings() {
  const gt = useGT();
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const preferences = useAtomValue(mobilePreferencesAtom);
  const workingShelfEnabled =
    AsyncResult.isSuccess(preferences) && preferences.value.workingShelfEnabled !== false;
  const boringSidebarEnabled =
    AsyncResult.isSuccess(preferences) && preferences.value.boringSidebarEnabled === true;

  return (
    <View className="gap-3">
      <SettingsSection title={gt`Sidebar`}>
        <SettingsSwitchRow
          icon="bolt.circle"
          label={gt`Working section`}
          value={workingShelfEnabled}
          onValueChange={(value) => {
            void savePreferences({ workingShelfEnabled: value });
          }}
        />
      </SettingsSection>
      <Text className="px-2 text-sm text-foreground-muted">
        <T>
          Fold working and monitoring threads into a Working section. They return to the top of the
          list when they need you. While this is on, active threads are ordered by time and cannot
          be moved.
        </T>
      </Text>
      <SettingsSection>
        <SettingsSwitchRow
          icon="folder"
          label={gt`Boring sidebar (group by project)`}
          value={boringSidebarEnabled}
          onValueChange={(value) => {
            void savePreferences({ boringSidebarEnabled: value });
          }}
        />
      </SettingsSection>
      <Text className="px-2 text-sm text-foreground-muted">
        {gt`Organize threads into project folders, similar to ${{ claudeCode: "Claude Code" }} and ${{ codex: "Codex" }}.`}
      </Text>
    </View>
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
        subtitle={gt`Start new threads in the last project you used on this device.`}
        value={useLastProject}
        onValueChange={(value) => {
          void savePreferences({ useLastProjectForNewThreads: value });
        }}
      />
    </SettingsSection>
  );
}

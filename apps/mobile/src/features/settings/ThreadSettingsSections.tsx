import { T, useGT, useMessages } from "gt-react-native";
import { Button } from "../../components/ui/Button";
import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts/settings";
import { AutoSettleDaysField } from "./components/AutoSettleDaysField";
import { useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type { ComponentProps } from "react";
import { View } from "react-native";

import { scopedSwitch } from "@t3tools/client-runtime/scoped-switch";
import { settingSwitchTargets } from "@t3tools/client-runtime/setting-switch";
import { planAutoSettleSettingsSync } from "@t3tools/client-runtime/state/scoped-server-settings";
import { AppText as Text } from "../../components/ui/AppText";
import { ScopedSwitchRow } from "../../components/ui/ScopedSwitchRow";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { PullRequestGlyph } from "../pull-requests/pullRequestGlyphs";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { SettingSwitch } from "./components/SettingSwitch";
import type { ScopedSettings } from "./useScopedSettingsTargets";

const AUTO_SETTLE_DEFAULT_DAYS = DEFAULT_SERVER_SETTINGS.sidebarAutoSettleAfterDays ?? 7;

/** Usage-limit and auto-settle rows of the Threads page, which also resets their overrides. */
export function AutoSettleSettingsRows({ page }: { readonly page: ScopedSettings }) {
  const gt = useGT();
  const m = useMessages();
  const { access, availability, projectSelected, targets, write } = page;
  const autoSettleKeys = ["sidebarAutoSettleOnMerge", "sidebarAutoSettleAfterDays"] as const;
  const autoSettle = availability(autoSettleKeys);
  const [reference] = autoSettle.targets;
  if (reference === undefined) return null;

  const { patch: autoSettlePatch, mismatches } = planAutoSettleSettingsSync(
    reference,
    autoSettle.targets,
  );
  const inactive = availability(["sidebarAutoSettleAfterDays"]);
  const inactiveDays = inactive.targets.flatMap(
    ({ settings }) => settings.sidebarAutoSettleAfterDays ?? [],
  );
  /** The first count in use, so turning it on for the rest keeps what is already set. */
  const afterDays = inactiveDays[0] ?? AUTO_SETTLE_DEFAULT_DAYS;
  const settlesInactive = inactiveDays.length === inactive.targets.length;
  // An older environment would settle these threads anyway.
  const offersKeepPullRequests =
    inactiveDays.length > 0 &&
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
        <ScopedSwitchRow
          icon="clock"
          label={gt`Inactive threads`}
          description={gt`After days without activity`}
          state={scopedSwitch(
            settingSwitchTargets(
              targets,
              ["sidebarAutoSettleAfterDays"],
              (settings) => settings.sidebarAutoSettleAfterDays !== null,
              access,
              m,
            ),
            m,
          )}
          saving={false}
          onChange={(on) => void write({ sidebarAutoSettleAfterDays: on ? afterDays : null })}
        />
        {settlesInactive ? (
          <View className="min-h-14 flex-row items-center gap-3 px-4 py-3">
            <View className="size-6" />
            <View className="min-w-0 flex-1 gap-1">
              <Text textRole="body" className="text-foreground">
                {gt`Inactive days`}
              </Text>
              {inactive.note === undefined ? null : (
                <Text textRole="footnote" className="text-foreground-muted" numberOfLines={1}>
                  {inactive.note}
                </Text>
              )}
            </View>
            <AutoSettleDaysField
              value={afterDays}
              disabled={inactive.disabled}
              onValueChange={(value) => void write({ sidebarAutoSettleAfterDays: value })}
            />
          </View>
        ) : null}
        {offersKeepPullRequests
          ? switchRow(
              "sidebarAutoSettleKeepPullRequests",
              PullRequestGlyph.pullRequest,
              gt`Keep threads with a PR`,
              gt`Until it merges or closes`,
            )
          : null}
      </SettingsSection>
      {mismatches.length > 0 ? (
        <SettingsSection title={gt`Across environments`}>
          <View className="gap-3 p-4">
            <Text className="text-base text-foreground">
              <T>Auto-settle defaults differ</T>
            </Text>
            <Text className="text-sm text-foreground-muted">
              {mismatches.map((mismatch) => mismatch.label).join(", ")}
            </Text>
            <Button
              label={gt`Apply auto-settle defaults`}
              tone="secondary"
              disabled={autoSettle.disabled}
              onPress={() => void write(autoSettlePatch)}
            />
          </View>
        </SettingsSection>
      ) : null}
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

import { backgroundCompactionDescription } from "@t3tools/client-runtime/contract-labels";
import { part, plural, T, useGT, useMessages } from "gt-react-native";
import { Notice } from "../../components/ui/Notice";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import { useEnvironmentsWithScope } from "../../state/session";
import { AutoSettleDaysField } from "./components/AutoSettleDaysField";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type { ComponentProps } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { autoSettleDays } from "@t3tools/client-runtime/setting-switch";
import { AppText as Text } from "../../components/ui/AppText";
import type { ScopedSwitchRow } from "../../components/ui/ScopedSwitchRow";
import { useEnvironments } from "../../state/environments";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { PullRequestGlyph } from "../pull-requests/pullRequestGlyphs";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSelectRow } from "./components/SettingsSelectRow";
import { SettingSwitch } from "./components/SettingSwitch";
import type { SettingsTarget } from "./settings-environment-filter";
import type { ScopedSettings } from "./useScopedSettingsTargets";
import { useEnvironmentSettingSave, useWithPendingSettings } from "./useSettingsWriter";

export function SettingsLabsRouteScreen() {
  const m = useMessages();
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const preferences = useAtomValue(mobilePreferencesAtom);
  const { environments } = useEnvironments();
  const connected = environments.some(
    (environment) =>
      environment.connection.phase === "connected" && environment.serverConfig != null,
  );

  // Preference load errors resolve to empty preferences, so this only waits out the first read.
  if (!AsyncResult.isSuccess(preferences))
    return <SettingsScreen title={gt`Labs`}>{null}</SettingsScreen>;

  return (
    <SettingsScreen title={gt`Labs`}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {preferences.value.labsWarningAccepted ? null : (
          <Notice
            tone="warning"
            icon="exclamationmark.triangle"
            title={gt`These are EXPERIMENTAL features.`}
            message={gt`Things here can break, change and disappear at any point`}
            dismissLabel={gt`Dismiss`}
            onDismiss={() => void savePreferences({ labsWarningAccepted: true })}
          />
        )}
        <MachineBetaSection
          title={gt`Thread groups`}
          icon="square.grid.2x2"
          capability="threadGroups"
          setting="threadGroupsEnabled"
          description={gt`Group related threads together by long-pressing any thread.`}
        />
        <MachineBetaSection
          title={gt`Delete old tool calls`}
          icon="trash"
          capability="deleteOldToolCalls"
          setting="deleteOldToolCalls"
          description={gt`Permanently delete outdated tool calls from old threads.`}
        />
        <MachineBetaSection
          title={gt`Your own browsers`}
          icon="globe"
          setting="externalBrowsersEnabled"
          description={gt`Agents can use Chrome, Firefox or Safari with your sign-ins, through the T3 Code extension.`}
        />
        <MachineBetaSection
          title={gt`Background compaction`}
          icon="arrow.down.right.and.arrow.up.left"
          setting="backgroundCompactionEnabled"
          description={m(backgroundCompactionDescription)}
        />
        {connected ? null : (
          <Text className="px-2 text-sm text-foreground-muted">
            {gt`Connect an environment to try its betas.`}
          </Text>
        )}
        <View className="gap-3">
          <SettingsSection title={gt`REALLY EARLY BE WARNED`}>
            <SettingsSwitchRow
              icon="text.bubble"
              label={gt`Fold background updates`}
              value={preferences.value.foldBackgroundUpdates === true}
              onValueChange={(value) => void savePreferences({ foldBackgroundUpdates: value })}
            />
          </SettingsSection>
          <Text className="px-2 text-sm text-foreground-muted">
            {gt`Collapse short subagent and PR updates once a newer reply arrives.`}
          </Text>
        </View>
      </ScrollView>
    </SettingsScreen>
  );
}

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

type MachineBetaSetting =
  | "deleteOldToolCalls"
  | "threadGroupsEnabled"
  | "externalBrowsersEnabled"
  | "backgroundCompactionEnabled";

/** One switch per connected machine that offers the beta, since each machine's own setting decides. */
function MachineBetaSection({
  title,
  icon,
  capability,
  setting,
  description,
}: {
  readonly title: string;
  readonly icon: ComponentProps<typeof SettingsSwitchRow>["icon"];
  readonly capability?: "deleteOldToolCalls" | "threadGroups";
  readonly setting: MachineBetaSetting;
  readonly description: string;
}) {
  const gt = useGT();
  const environments = useWithPendingSettings(useEnvironments().environments);
  const supported = environments.filter(
    (environment): environment is SettingsTarget =>
      environment.connection.phase === "connected" &&
      environment.serverConfig != null &&
      (capability === undefined ||
        environment.serverConfig.environment.capabilities[capability] === true),
  );
  const writable = useEnvironmentsWithScope(supported, AuthSettingsWriteScope);
  const saveSetting = useEnvironmentSettingSave();
  if (supported.length === 0) return null;
  return (
    <View className="gap-3">
      <SettingsSection title={gt`Beta: ${{ feature: title }}`}>
        {supported.map((environment) => {
          const policy = environment.serverConfig.managedPolicy;
          const managed = isManagedSettingPath(policy, setting);
          return (
            <SettingsSwitchRow
              key={environment.environmentId}
              icon={icon}
              label={environment.label}
              {...(managed
                ? {
                    subtitle: gt`Managed by ${{ organization: policy?.organization }}.`,
                  }
                : {})}
              value={environment.serverConfig.settings[setting] === true}
              disabled={managed || !writable.has(environment.environmentId)}
              onValueChange={(value) => void saveSetting(environment, { [setting]: value })}
            />
          );
        })}
      </SettingsSection>
      <Text className="px-2 text-sm text-foreground-muted">{description}</Text>
    </View>
  );
}

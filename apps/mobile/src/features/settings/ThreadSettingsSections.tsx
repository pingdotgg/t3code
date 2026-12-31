import { backgroundCompactionDescription } from "@t3tools/client-runtime/contract-labels";
import {
  remoteDesktopDescription,
  remoteDesktopHostNote,
} from "@t3tools/client-runtime/remote-desktop";
import {
  hiddenSettingInUse,
  hiddenSettingsTitle,
  hiddenSettingsVisible,
} from "@t3tools/client-runtime/hidden-settings";
import { T, useGT, useMessages } from "gt-react-native";
import { Button } from "../../components/ui/Button";
import { Notice } from "../../components/ui/Notice";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { ExecutionEnvironmentPlatformOs } from "@t3tools/contracts/environment";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import {
  type ServerSettingsPatch,
  DEFAULT_SERVER_SETTINGS,
  requiredScopesForServerSettingsPatch,
} from "@t3tools/contracts/settings";
import { environmentSession, sessionHasScope, useEnvironmentsWithScope } from "../../state/session";
import { AutoSettleDaysField } from "./components/AutoSettleDaysField";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { useAtomValue } from "@effect/atom-react";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import type { ComponentProps } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { settingSwitch } from "@t3tools/client-runtime/scoped-switch";
import { supportsSharedSettingsSync } from "@t3tools/client-runtime/state/shared-settings";
import { AppText as Text } from "../../components/ui/AppText";
import { ScopedSwitchRow } from "../../components/ui/ScopedSwitchRow";
import { useEnvironments, type EnvironmentPresentation } from "../../state/environments";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { PullRequestGlyph } from "../pull-requests/pullRequestGlyphs";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { SettingsScreen } from "./components/SettingsScreen";
import { planAutoSettleSettingsSync, type AutoSettleSettings } from "./autoSettleSettingsSync";
import { useSettingsEnvironmentFilter } from "./settings-environment-filter";
import { useHiddenSettingsState } from "./useHiddenSettings";
import { managedSettingReason, resolveMobileSettingsTargets } from "./settings-scoped-server";

export function SettingsLabsRouteScreen() {
  const m = useMessages();
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const preferences = useAtomValue(mobilePreferencesAtom);
  const hiddenSettings = useHiddenSettingsState();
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
        {/* First, so opening Labs with the search phrase shows it without scrolling. */}
        {hiddenSettingsVisible(hiddenSettings) ? (
          <View className="gap-3">
            <SettingsSection title={m(hiddenSettingsTitle)}>
              <SettingsSwitchRow
                icon="text.bubble"
                label={gt`Fold background updates`}
                value={hiddenSettings.foldBackgroundUpdates}
                onValueChange={(value) => void savePreferences({ foldBackgroundUpdates: value })}
              />
            </SettingsSection>
            <Text className="px-2 text-sm text-foreground-muted">
              {gt`Collapse short subagent and PR updates once a newer reply arrives.`}
            </Text>
            {hiddenSettingInUse(hiddenSettings) ? null : (
              <Button
                label={gt`Hide again`}
                tone="secondary"
                onPress={() => void savePreferences({ hiddenSettingsUnlocked: false })}
              />
            )}
          </View>
        ) : null}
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
          title={gt`Background compaction`}
          icon="arrow.down.right.and.arrow.up.left"
          setting="backgroundCompactionEnabled"
          description={m(backgroundCompactionDescription)}
        />
        <MachineBetaSection
          title={gt`Remote desktop`}
          icon="desktopcomputer"
          capability="remoteDesktop"
          setting="remoteDesktop"
          description={m(remoteDesktopDescription)}
          hostNote={(os) => remoteDesktopHostNote(os, m)}
        />
        {connected ? null : (
          <Text className="px-2 text-sm text-foreground-muted">
            {gt`Connect an environment to try its betas.`}
          </Text>
        )}
      </ScrollView>
    </SettingsScreen>
  );
}

const AUTO_SETTLE_DEFAULT_DAYS = DEFAULT_SERVER_SETTINGS.sidebarAutoSettleAfterDays ?? 7;

/**
 * Usage-limit and auto-settle rows. The Threads page owns their writes, so they share its queue
 * with the page's other project overrides, and their project override reset.
 */
export function AutoSettleSettingsRows(props: {
  readonly write: (patch: ServerSettingsPatch) => void;
  readonly pending: boolean;
}) {
  const m = useMessages();
  const gt = useGT();
  const { selectedTargets, projectGroups, selectedProjectKey } = useSettingsEnvironmentFilter();
  const selectedProject = projectGroups.find((group) => group.key === selectedProjectKey);
  const writableEnvironments = useEnvironmentsWithScope(selectedTargets, AuthSettingsWriteScope);
  const projectSelected = selectedProjectKey !== null;

  const projectMembers = projectSelected
    ? (selectedProject?.members.map((member) => member.project) ?? [])
    : null;
  const displayTargets = resolveMobileSettingsTargets(
    selectedTargets.filter(supportsSharedSettingsSync),
    projectMembers,
  );
  const pageTargets = resolveMobileSettingsTargets(selectedTargets, projectMembers);
  // The page saves to all its targets, so any read-only one blocks the save.
  const canWriteSettings =
    displayTargets.length > 0 &&
    pageTargets.every((target) => writableEnvironments.has(target.environment.environmentId));
  const reference = displayTargets[0] ?? null;
  const referenceSettings = reference?.settings ?? null;

  if (reference === null || referenceSettings === null) {
    return null;
  }

  const writeToAll = (
    patch: Partial<AutoSettleSettings> & {
      autoResumeLimitedThreads?: boolean;
      snoozeLimitedThreads?: boolean;
      sidebarAutoSettleKeepPullRequests?: boolean;
    },
  ) => props.write(patch);

  const { patch: autoSettlePatch, mismatches } = planAutoSettleSettingsSync(
    {
      environmentId: reference.environment.environmentId,
      projectId: reference.projectId,
      settings: referenceSettings,
    },
    displayTargets.map((target) => ({
      environmentId: target.environment.environmentId,
      projectId: target.projectId,
      label: target.environment.label,
      settings: target.settings,
    })),
  );

  const disabled = !canWriteSettings || props.pending;
  const managed = (...keys: string[]) => managedSettingReason(displayTargets, keys, m);
  const disabledFor = (...keys: string[]) => disabled || managed(...keys) !== undefined;
  const inactiveDays = displayTargets.flatMap(
    ({ settings }) => settings.sidebarAutoSettleAfterDays ?? [],
  );
  /** The first count in use, so turning it on for the rest keeps what is already set. */
  const afterDays = inactiveDays[0] ?? AUTO_SETTLE_DEFAULT_DAYS;
  const settlesInactive = inactiveDays.length === displayTargets.length;
  // An older environment would settle these threads anyway.
  const offersKeepPullRequests =
    inactiveDays.length > 0 &&
    pageTargets.every(
      ({ environment }) =>
        environment.serverConfig.environment.capabilities.threadAutoSettlementScope === true,
    );
  const switchRow = (
    key:
      | "autoResumeLimitedThreads"
      | "snoozeLimitedThreads"
      | "sidebarAutoSettleOnMerge"
      | "sidebarAutoSettleKeepPullRequests",
    icon: ComponentProps<typeof ScopedSwitchRow>["icon"],
    label: string,
    description: string,
  ) => (
    <ScopedSwitchRow
      icon={icon}
      label={label}
      description={description}
      state={{
        ...settingSwitch(displayTargets, (settings) => settings[key], managed(key), m),
        disabled: disabledFor(key),
      }}
      saving={false}
      onChange={(value) => writeToAll({ [key]: value })}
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
          state={{
            ...settingSwitch(
              displayTargets,
              (settings) => settings.sidebarAutoSettleAfterDays !== null,
              managed("sidebarAutoSettleAfterDays"),
              m,
            ),
            disabled: disabledFor("sidebarAutoSettleAfterDays"),
          }}
          saving={false}
          onChange={(on) => writeToAll({ sidebarAutoSettleAfterDays: on ? afterDays : null })}
        />
        {settlesInactive ? (
          <View className="min-h-14 flex-row items-center gap-3 px-4 py-3">
            <View className="size-6" />
            <Text textRole="body" className="flex-1 text-foreground">
              {gt`Inactive days`}
            </Text>
            <AutoSettleDaysField
              value={afterDays}
              disabled={disabledFor("sidebarAutoSettleAfterDays")}
              onValueChange={(value) => writeToAll({ sidebarAutoSettleAfterDays: value })}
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
      {!props.pending && mismatches.length > 0 ? (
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
              disabled={disabledFor("sidebarAutoSettleOnMerge", "sidebarAutoSettleAfterDays")}
              onPress={() => writeToAll(autoSettlePatch)}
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

type MachineBetaSetting =
  | "deleteOldToolCalls"
  | "threadGroupsEnabled"
  | "backgroundCompactionEnabled"
  | "remoteDesktop";

/** One switch per connected machine that offers the beta, since each machine's own setting decides. */
function MachineBetaSection({
  title,
  icon,
  capability,
  setting,
  description,
  hostNote,
}: {
  readonly title: string;
  readonly icon: ComponentProps<typeof SettingsSwitchRow>["icon"];
  readonly capability?: "deleteOldToolCalls" | "threadGroups" | "remoteDesktop";
  readonly setting: MachineBetaSetting;
  readonly description: string;
  /** What one kind of host adds to the description, said once for each kind listed. */
  readonly hostNote?: (os: ExecutionEnvironmentPlatformOs) => string | null;
}) {
  const gt = useGT();
  const { environments } = useEnvironments();
  // A machine that stopped offering a beta it has on stays listed, so it can be turned off.
  const supported = environments.flatMap((environment) =>
    environment.connection.phase === "connected" &&
    environment.serverConfig != null &&
    (capability === undefined ||
      environment.serverConfig.environment.capabilities[capability] === true ||
      environment.serverConfig.settings[setting] === true)
      ? [{ environment, os: environment.serverConfig.environment.platform.os }]
      : [],
  );
  if (supported.length === 0) return null;
  const hostNotes = new Set(
    supported.map(({ os }) => hostNote?.(os) ?? null).filter((note) => note !== null),
  );
  return (
    <View className="gap-3">
      <SettingsSection title={gt`Beta: ${{ feature: title }}`}>
        {supported.map(({ environment }) => (
          <MachineBetaRow
            key={environment.environmentId}
            environment={environment}
            icon={icon}
            setting={setting}
          />
        ))}
      </SettingsSection>
      <Text className="px-2 text-sm text-foreground-muted">
        {[description, ...hostNotes].join(" ")}
      </Text>
    </View>
  );
}

function MachineBetaRow({
  environment,
  icon,
  setting,
}: {
  readonly environment: EnvironmentPresentation;
  readonly icon: ComponentProps<typeof SettingsSwitchRow>["icon"];
  readonly setting: MachineBetaSetting;
}) {
  const gt = useGT();
  const value = environment.serverConfig?.settings[setting] === true;
  // The scopes the host asks of this change, which differ by setting and by direction.
  const permitted = useAtomValue(
    environmentSession.sessionStateAtom(environment.environmentId),
    (session) =>
      requiredScopesForServerSettingsPatch({ [setting]: !value }).every((scope) =>
        sessionHasScope(session, scope),
      ),
  );
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: `${setting} beta update`,
    reportFailure: true,
  });
  const policy = environment.serverConfig?.managedPolicy;
  const managed = isManagedSettingPath(policy, setting);
  return (
    <SettingsSwitchRow
      icon={icon}
      label={environment.label}
      {...(managed
        ? {
            subtitle: gt`Managed by ${{ organization: policy?.organization }}.`,
          }
        : {})}
      value={value}
      disabled={managed || !permitted}
      onValueChange={(next) =>
        void updateSettings({
          environmentId: environment.environmentId,
          input: {
            patch: { [setting]: next },
          },
        })
      }
    />
  );
}

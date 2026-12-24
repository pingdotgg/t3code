import { useAuth } from "@clerk/expo";
import { useAtomValue } from "@effect/atom-react";
import {
  deleteOldToolCallsConfirmation,
  managedCapabilityDenial,
} from "@t3tools/client-runtime/contract-labels";
import {
  parseWorkflowSkippedRunsKept,
  skippedRunsConfirmation,
  WORKFLOW_SKIPPED_RUNS_CHOICES,
} from "@t3tools/client-runtime/workflow-history-setting";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { ServerSettingsPatch } from "@t3tools/contracts/settings";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT, useMessages } from "gt-react-native";
import type { ComponentProps, ReactNode } from "react";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { scopedSwitch } from "@t3tools/client-runtime/scoped-switch";
import { ScopedSwitchRow } from "../../components/ui/ScopedSwitchRow";
import * as Dialog from "../../components/ui/Dialog";
import { Notice } from "../../components/ui/Notice";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { appAtomRegistry } from "../../state/atom-registry";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentsWithScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { hasCloudPublicConfig } from "../cloud/publicConfig";
import { openAccount } from "../layout/account-presentation";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { SettingsRow } from "./components/SettingsRow";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSelectRow } from "./components/SettingsSelectRow";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { useSettingsEnvironmentFilter } from "./settings-environment-filter";
import {
  planScopedSettingsPatch,
  resolveScopedSettingsTargets,
  settingAvailability,
  settingsFilterScope,
  uniformMobileSetting,
} from "@t3tools/client-runtime/state/scoped-server-settings";
import { canWriteSettingsNow } from "./useScopedSettingsTargets";
import { useSettingsWriter, useWithPendingSettings } from "./useSettingsWriter";

export function SettingsLabsRouteScreen() {
  const gt = useGT();
  const environmentMenu = useSettingsEnvironmentMenu();
  const insets = useSafeAreaInsets();
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const preferences = useAtomValue(mobilePreferencesAtom);
  const boringSidebarEnabled =
    AsyncResult.isSuccess(preferences) && preferences.value.boringSidebarEnabled === true;

  // Preference load errors resolve to empty preferences, so this only waits out the first read.
  if (!AsyncResult.isSuccess(preferences))
    return <SettingsScreen title={gt`Labs`}>{null}</SettingsScreen>;

  return (
    <SettingsScreen title={gt`Labs`} menus={[environmentMenu]}>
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
            title={gt`Experimental features`}
            message={gt`Things here can break, change and disappear at any point`}
            dismissLabel={gt`Dismiss`}
            onDismiss={() => void savePreferences({ labsWarningAccepted: true })}
          />
        )}
        <SettingsSection
          title={gt`Sidebar`}
          footer={gt`Groups threads into project folders. Pinned, Snoozed and Settled stay outside them.`}
        >
          <SettingsSwitchRow
            icon="folder"
            label={gt`Boring sidebar`}
            value={boringSidebarEnabled}
            onValueChange={(value) => void savePreferences({ boringSidebarEnabled: value })}
          />
          <SettingsSwitchRow
            icon="paintbrush"
            label={gt`Group color background`}
            value={preferences.value.sidebarThreadGroupTint === true}
            onValueChange={(value) => void savePreferences({ sidebarThreadGroupTint: value })}
          />
        </SettingsSection>
        <ServerBetas />
      </ScrollView>
    </SettingsScreen>
  );
}

type ServerBeta =
  | "threadGroupsEnabled"
  | "guestSharingEnabled"
  | "workflowsEnabled"
  | "backgroundCompactionEnabled"
  | "fastWorktreeCheckout"
  | "deleteOldToolCalls";

/** The betas the environments in the filter offer. They hold for every project of a server. */
function ServerBetas() {
  const gt = useGT();
  const { selectedTargets, selectedProjectKey } = useSettingsEnvironmentFilter();
  if (selectedTargets.length === 0 || selectedProjectKey !== null) {
    return (
      <Text className="px-2 text-sm text-foreground-muted">
        {selectedTargets.length === 0
          ? gt`Use the filter above to select a connected environment.`
          : gt`Environment-wide setting. Select All projects to change it.`}
      </Text>
    );
  }
  return (
    <>
      <ServerBetaSection
        label={gt`Thread groups`}
        icon="square.grid.2x2"
        capability="threadGroups"
        setting="threadGroupsEnabled"
        description={gt`Long-press a thread and pick Add to group under More. Forks join on their own.`}
      />
      {/* Clerk is only mounted when this build has T3 Connect. */}
      {hasCloudPublicConfig() ? <GuestLinksWithSignIn /> : <GuestLinks />}
      <ServerBetaSection
        label={gt`Workflows`}
        icon="flowchart"
        setting="workflowsEnabled"
        description={gt`Runs multi-step workflows from server files. While off, runs wait.`}
      >
        <SkippedRunsRow />
      </ServerBetaSection>
      <ServerBetaSection
        label={gt`Background compaction`}
        icon="arrow.down.right.and.arrow.up.left"
        setting="backgroundCompactionEnabled"
        description={gt`Shorter pauses when context is compacted. Some agents apply it after a restart.`}
      />
      <ServerBetaSection
        label={gt`Fast worktree checkout`}
        icon="bolt.circle"
        capability="fastWorktreeCheckout"
        setting="fastWorktreeCheckout"
        description={gt`On a Mac, clones new worktrees from a cached checkout. Off deletes the cache.`}
      />
      <ServerBetaSection
        label={gt`Delete old tool calls`}
        icon="trash"
        capability="deleteOldToolCalls"
        setting="deleteOldToolCalls"
        description={gt`Permanently deletes old tool calls and reasoning. Messages and answers stay.`}
        confirmOn={deleteOldToolCallsConfirmation}
      />
    </>
  );
}

function GuestLinksWithSignIn() {
  const gt = useGT();
  const { isLoaded, isSignedIn } = useAuth({ treatPendingAsSignedOut: false });
  if (!isLoaded || isSignedIn) return <GuestLinks />;
  return (
    <SettingsSection
      footer={gt`Share a thread with a guest who watches it live. Needs T3 Connect.`}
    >
      <SettingsRow
        icon="person.2"
        label={gt`Guest links`}
        value={gt`Sign in`}
        valuePosition="trailing"
        onPress={openAccount}
      />
    </SettingsSection>
  );
}

function GuestLinks() {
  const gt = useGT();
  const m = useMessages();
  const { selectedTargets } = useSettingsEnvironmentFilter();
  // Guests arrive through T3 Connect, so a policy that turns Connect off turns this off too.
  const denied = selectedTargets
    .map((target) => managedCapabilityDenial(target.serverConfig.managedPolicy, "connect", m))
    .find((denial) => denial !== undefined);
  return (
    <ServerBetaSection
      label={gt`Guest links`}
      icon="person.2"
      setting="guestSharingEnabled"
      deniedOn={denied}
      description={gt`Guests watch a thread live; you approve what they send. Off stops every guest link.`}
    />
  );
}

/** One switch for every environment in the filter that offers the beta. */
function useServerBeta(
  settings: readonly string[],
  capability?: "fastWorktreeCheckout" | "deleteOldToolCalls" | "threadGroups",
) {
  const m = useMessages();
  const { selectedTargets } = useSettingsEnvironmentFilter();
  const reported = selectedTargets.filter(
    (target) =>
      capability === undefined || target.serverConfig.environment.capabilities[capability] === true,
  );
  const offering = useWithPendingSettings(reported);
  const scope = settingsFilterScope(offering, null);
  const all = resolveScopedSettingsTargets(scope, offering);
  const writable = useEnvironmentsWithScope(selectedTargets, AuthSettingsWriteScope);
  const save = useSettingsWriter();
  const availability = settingAvailability(all, settings, (id) => writable.has(id), m);
  return {
    targets: availability.targets,
    note: availability.note,
    disabled: availability.disabled,
    saving: offering.some((target, index) => target !== reported[index]),
    write: (patch: ServerSettingsPatch) =>
      void save(
        all.map((target) => target.environment),
        (current) =>
          planScopedSettingsPatch(scope, current, patch, { canWrite: canWriteSettingsNow }, m),
      ),
  };
}

function ServerBetaSection(props: {
  readonly label: string;
  readonly icon: ComponentProps<typeof SettingsSwitchRow>["icon"];
  readonly setting: ServerBeta;
  readonly capability?: "fastWorktreeCheckout" | "deleteOldToolCalls" | "threadGroups";
  readonly description: string;
  /** Why it can't be turned on. Turning it off still works. */
  readonly deniedOn?: string | undefined;
  /** Asked before turning it on, for a beta that deletes data. */
  readonly confirmOn?: typeof deleteOldToolCallsConfirmation;
  readonly children?: ReactNode;
}) {
  const { setting, confirmOn } = props;
  const m = useMessages();
  const { targets, note, disabled, saving, write } = useServerBeta([setting], props.capability);
  if (targets.length === 0) return null;
  const value = uniformMobileSetting(targets, setting);
  const denied = value === true ? undefined : props.deniedOn;
  const state = scopedSwitch(
    targets.map(({ environment, settings }) => ({
      environment,
      on: settings[setting] === true,
      blocked: { on: props.deniedOn ?? null, off: null },
    })),
    m,
  );
  const change = (next: boolean) => {
    const apply = () => write({ [setting]: next });
    if (!next || confirmOn === undefined) return apply();
    void Dialog.confirm({
      ...confirmOn(
        targets.map((target) => target.environment.label),
        m,
      ),
      destructive: true,
      onConfirm: apply,
    });
  };
  return (
    <SettingsSection footer={note ?? denied ?? props.description}>
      <ScopedSwitchRow
        icon={props.icon}
        label={props.label}
        state={{ ...state, disabled: disabled || state.disabled }}
        saving={saving}
        onChange={change}
      />
      {value === false ? null : props.children}
    </SettingsSection>
  );
}

function SkippedRunsRow() {
  const gt = useGT();
  const m = useMessages();
  const { targets, disabled, write } = useServerBeta(["workflowSkippedRunsKept"]);
  const kept = uniformMobileSetting(targets, "workflowSkippedRunsKept");
  const label = gt`Skipped runs kept`;
  const choices = [
    ...new Set([...WORKFLOW_SKIPPED_RUNS_CHOICES, ...(kept === null ? [] : [kept])]),
  ].sort((left, right) => left - right);
  const save = (next: number) => {
    if (next === kept) return;
    const apply = () => write({ workflowSkippedRunsKept: next });
    // Read now: another client may have raised it since this menu opened.
    const drops = targets.some((target) => {
      const settings =
        appAtomRegistry.get(
          serverEnvironment.settingsValueAtom(target.environment.environmentId),
        ) ?? target.settings;
      return settings.workflowSkippedRunsKept > next;
    });
    if (!drops) return apply();
    void Dialog.confirm({
      ...skippedRunsConfirmation(
        next,
        targets.map((target) => target.environment.label),
        m,
      ),
      destructive: true,
      onConfirm: apply,
    });
  };
  return (
    <SettingsSelectRow
      icon="list.number"
      label={label}
      value={kept === null ? gt`Mixed` : String(kept)}
      borderTop
      actions={
        disabled
          ? []
          : [
              ...choices.map((choice) => ({
                id: String(choice),
                title: String(choice),
                state: choice === kept ? ("on" as const) : ("off" as const),
              })),
              { id: "other", title: gt`Other…` },
            ]
      }
      onSelect={(id) => {
        if (id !== "other") return save(Number(id));
        void Dialog.prompt({
          title: label,
          message: gt`Each workflow keeps this many.`,
          initialValue: kept === null ? "" : String(kept),
          confirmText: gt`Save`,
          onConfirm: (text) => {
            const typed = parseWorkflowSkippedRunsKept(text);
            if (typed !== null) save(typed);
          },
        });
      }}
    />
  );
}

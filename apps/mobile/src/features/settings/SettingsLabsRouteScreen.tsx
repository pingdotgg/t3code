import { useAuth } from "@clerk/expo";
import { useAtomValue } from "@effect/atom-react";
import {
  backgroundCompactionDescription,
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
import { type ComponentProps, type ReactNode, useState } from "react";
import { Platform, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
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
  managedSettingReason,
  resolveMobileSettingsTargets,
  uniformMobileSetting,
} from "./settings-scoped-server";
import { useSettingsWriter } from "./useSettingsWriter";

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
            title={gt`These are EXPERIMENTAL features.`}
            message={gt`Things here can break, change and disappear at any point`}
            dismissLabel={gt`Dismiss`}
            onDismiss={() => void savePreferences({ labsWarningAccepted: true })}
          />
        )}
        <View className="gap-3">
          <SettingsSection title={gt`Sidebar`}>
            <SettingsSwitchRow
              icon="folder"
              label={gt`Boring sidebar (group by project)`}
              value={boringSidebarEnabled}
              onValueChange={(value) => {
                void savePreferences({ boringSidebarEnabled: value });
              }}
            />
            <SettingsSwitchRow
              icon="paintbrush"
              label={gt`Group color background`}
              value={preferences.value.sidebarThreadGroupTint === true}
              onValueChange={(value) => void savePreferences({ sidebarThreadGroupTint: value })}
            />
          </SettingsSection>
          <Text className="px-2 text-sm text-foreground-muted">
            {gt`Group sidebar threads into project folders. Pinned threads stay on top, and Snoozed and Settled stay below the folders.`}
          </Text>
        </View>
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
  const m = useMessages();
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
        description={
          Platform.OS === "ios"
            ? gt`Long-press a thread. Choose More → Add to group, or More → Group if already grouped. Forks and agent-started threads join automatically. Subagents stay separate.`
            : gt`Long-press a thread. Under More (then Organize if shown), choose Add to group or Move to group. Forks and agent-started threads join automatically. Subagents stay separate.`
        }
      />
      {/* Clerk is only mounted when this build has T3 Connect. */}
      {hasCloudPublicConfig() ? <GuestLinksWithSignIn /> : <GuestLinks />}
      <ServerBetaSection
        label={gt`Workflows`}
        icon="flowchart"
        setting="workflowsEnabled"
        description={gt`Run multi-step workflows from files on the server. While off, runs wait until it is on again.`}
      >
        <SkippedRunsRow />
      </ServerBetaSection>
      <ServerBetaSection
        label={gt`Background compaction`}
        icon="arrow.down.right.and.arrow.up.left"
        setting="backgroundCompactionEnabled"
        description={m(backgroundCompactionDescription)}
      />
      <ServerBetaSection
        label={gt`Fast worktree checkout`}
        icon="bolt.circle"
        capability="fastWorktreeCheckout"
        setting="fastWorktreeCheckout"
        description={gt`On a Mac, clone new worktrees from a checkout cached in the T3 home folder instead of writing every file. Uses Git’s normal checkout when it can’t. Turning it off deletes the cache.`}
      />
      <ServerBetaSection
        label={gt`Delete old tool calls`}
        icon="trash"
        capability="deleteOldToolCalls"
        setting="deleteOldToolCalls"
        description={gt`Permanently delete tool calls and reasoning after a subagent is idle for 2 days or another thread for 30 days, and long tool input and output from before a compaction after 2 days. Messages and answers stay. Runs only when the database is over 1 GiB.`}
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
      description={gt`Share a thread with a guest who watches it live and sends messages you approve. Needs T3 Connect. Turning it off stops every guest link.`}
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
  const targets = resolveMobileSettingsTargets(
    selectedTargets.filter(
      (target) =>
        capability === undefined ||
        target.serverConfig.environment.capabilities[capability] === true,
    ),
    null,
  );
  const writable = useEnvironmentsWithScope(selectedTargets, AuthSettingsWriteScope);
  const writeSettings = useSettingsWriter();
  const [saving, setSaving] = useState(false);
  const managed = managedSettingReason(targets, settings, m);
  return {
    targets,
    managed,
    disabled:
      saving ||
      managed !== undefined ||
      !targets.every((target) => writable.has(target.environment.environmentId)),
    write: (patch: ServerSettingsPatch) => {
      setSaving(true);
      void writeSettings(
        targets,
        targets.map((target) => ({ environmentId: target.environment.environmentId, patch })),
      ).finally(() => setSaving(false));
    },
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
  readonly children?: ReactNode;
}) {
  const { setting } = props;
  const { targets, managed, disabled, write } = useServerBeta([setting], props.capability);
  if (targets.length === 0) return null;
  const value = uniformMobileSetting(targets, setting);
  const denied = value === true ? undefined : props.deniedOn;
  // Mixed and denied: the row reads on, so the only change it offers is off everywhere.
  const shown = value === null && denied !== undefined ? true : value;
  return (
    <SettingsSection footer={managed ?? denied ?? props.description}>
      <SettingsSwitchRow
        icon={props.icon}
        label={props.label}
        value={shown}
        disabled={disabled || (denied !== undefined && value === false)}
        onValueChange={(next) => write({ [setting]: next })}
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

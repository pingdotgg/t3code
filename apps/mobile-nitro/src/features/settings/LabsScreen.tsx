import { useAtomValue } from "@effect/atom-react";
import {
  backgroundCompactionDescription,
  managedCapabilityDenial,
} from "@t3tools/client-runtime/contract-labels";
import { runAtomCommand, squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  parseWorkflowSkippedRunsKept,
  skippedRunsConfirmation,
  WORKFLOW_SKIPPED_RUNS_CHOICES,
} from "@t3tools/client-runtime/workflow-history-setting";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { ServerSettingsPatch } from "@t3tools/contracts/settings";
import { msg } from "gt-i18n";
import { Platform } from "nitro-ui-core";
import { Text, View } from "nitro-ui-renderer";
import { type ReactNode, useState } from "react";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { cloudAccountAtom, cloudAccountLoadedAtom } from "../../state/cloud.ts";
import {
  preferencesAtom,
  preferencesLoadedAtom,
  savePreferences,
} from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { readEnvironmentScope, serverEnvironment } from "../../state/server.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert, confirm, prompt } from "../../ui/uikit.ts";
import { Note, SettingsPage, ToggleRow, ValueRow } from "./controls.tsx";
import {
  type SettingsTarget,
  useSettingsEnvironmentMenu,
  useSettingsScopeFilter,
} from "./EnvironmentPicker.tsx";
import {
  managedSettingReason,
  resolveMobileSettingsTargets,
  uniformMobileSetting,
} from "./scopedServerSettings.ts";
import { openAccount } from "./T3ConnectProfilePage.tsx";

type ServerBeta =
  | "threadGroupsEnabled"
  | "guestSharingEnabled"
  | "workflowsEnabled"
  | "backgroundCompactionEnabled"
  | "fastWorktreeCheckout"
  | "deleteOldToolCalls";

/** apps/mobile's Labs page: this device's betas, then those of the environments in the filter. */
export function LabsScreen() {
  const m = useMessages();
  const environmentMenu = useSettingsEnvironmentMenu();
  const preferencesLoaded = useAtomValue(preferencesLoadedAtom);
  const noticeDismissed = useAtomValue(preferencesAtom, (prefs) => prefs.labsWarningAccepted);
  const groupTint = useAtomValue(preferencesAtom, (prefs) => prefs.sidebarThreadGroupTint);
  const boringSidebarEnabled = useAtomValue(preferencesAtom, (prefs) => prefs.boringSidebarEnabled);
  const { availableTargets, selectedTargets, selectedProjectKey } = useSettingsScopeFilter();
  return (
    <View layout={{ flex: 1 }}>
      <NavigationBar
        itemStyle="standard"
        title={{ text: m(msg("Labs")) }}
        {...(environmentMenu.filters === null ? {} : { filters: environmentMenu.filters })}
      />
      <SettingsPage>
        {preferencesLoaded && !noticeDismissed ? <LabsNotice key="labs-notice" /> : null}
        <GroupedSection
          key="sidebar"
          title={m(msg("Sidebar"))}
          footer={m(
            msg(
              "Group sidebar threads into project folders. Pinned threads stay on top, and Snoozed and Settled stay below the folders.",
            ),
          )}
        >
          <ToggleRow
            title={m(msg("Boring sidebar (group by project)"))}
            value={boringSidebarEnabled}
            onChange={(value) => void savePreferences({ boringSidebarEnabled: value })}
          />
          <ToggleRow
            title={m(msg("Group color background"))}
            value={groupTint}
            onChange={(value) => void savePreferences({ sidebarThreadGroupTint: value })}
          />
        </GroupedSection>
        {selectedTargets.length === 0 ? (
          <Note key="empty">
            {availableTargets.length === 0
              ? m(msg("Connect an environment to try its betas."))
              : m(msg("Use the filter above to select a connected environment."))}
          </Note>
        ) : selectedProjectKey !== null ? (
          <Note key="project">
            {m(msg("Environment-wide setting. Select All projects to change it."))}
          </Note>
        ) : (
          <ServerBetas key="servers" environments={selectedTargets} />
        )}
      </SettingsPage>
    </View>
  );
}

function LabsNotice() {
  const m = useMessages();
  const theme = useTheme();
  return (
    <View
      layout={{
        flexDirection: "row",
        gap: 12,
        paddingTop: 12,
        paddingBottom: 12,
        paddingLeft: 14,
        paddingRight: 6,
        borderWidth: 1,
      }}
      style={{
        background: theme.warningBackground,
        borderColor: theme.warningBorder,
        cornerRadius: 16,
      }}
    >
      <View layout={{ paddingTop: 2 }}>
        <Icon name="exclamationmark.triangle" size={16} color={theme.warningForeground} />
      </View>
      <View layout={{ flex: 1, gap: 2 }}>
        <Text fontSize={16} fontWeight="bold" color={theme.warningForeground} numberOfLines={0}>
          {m(msg("These are EXPERIMENTAL features."))}
        </Text>
        <Text fontSize={14} color={theme.warningForeground} numberOfLines={0}>
          {m(msg("Things here can break, change and disappear at any point"))}
        </Text>
      </View>
      <Pressable
        onPress={() => void savePreferences({ labsWarningAccepted: true })}
        layout={{
          width: 40,
          height: 40,
          marginTop: -10,
          alignItems: "center",
          justifyContent: "center",
        }}
      >
        <Icon name="xmark" size={14} color={theme.warningForeground} />
      </Pressable>
    </View>
  );
}

interface BetaProps {
  readonly environments: ReadonlyArray<SettingsTarget>;
}

function ServerBetas({ environments }: BetaProps) {
  const m = useMessages();
  return (
    <>
      <ServerBetaSection
        label={m(msg("Thread groups"))}
        environments={environments}
        capability="threadGroups"
        setting="threadGroupsEnabled"
        description={m(
          Platform.OS === "ios"
            ? msg(
                "Long-press a thread. Choose More → Add to group, or More → Group if already grouped. Forks and agent-started threads join automatically. Subagents stay separate.",
              )
            : msg(
                "Long-press a thread. Under More (then Organize if shown), choose Add to group or Move to group. Forks and agent-started threads join automatically. Subagents stay separate.",
              ),
        )}
      />
      <GuestLinks environments={environments} />
      <ServerBetaSection
        label={m(msg("Workflows"))}
        environments={environments}
        setting="workflowsEnabled"
        description={m(
          msg(
            "Run multi-step workflows from files on the server. While off, runs wait until it is on again.",
          ),
        )}
      >
        <SkippedRunsRow environments={environments} />
      </ServerBetaSection>
      <ServerBetaSection
        label={m(msg("Background compaction"))}
        environments={environments}
        setting="backgroundCompactionEnabled"
        description={m(backgroundCompactionDescription)}
      />
      <ServerBetaSection
        label={m(msg("Fast worktree checkout"))}
        environments={environments}
        capability="fastWorktreeCheckout"
        setting="fastWorktreeCheckout"
        description={m(
          msg(
            "On a Mac, clone new worktrees from a checkout cached in the T3 home folder instead of writing every file. Uses Git’s normal checkout when it can’t. Turning it off deletes the cache.",
          ),
        )}
      />
      <ServerBetaSection
        label={m(msg("Delete old tool calls"))}
        environments={environments}
        capability="deleteOldToolCalls"
        setting="deleteOldToolCalls"
        description={m(
          msg(
            "Permanently delete tool calls and reasoning after a subagent is idle for 2 days or another thread for 30 days, and long tool input and output from before a compaction after 2 days. Messages and answers stay. Runs only when the database is over 1 GiB.",
          ),
        )}
      />
    </>
  );
}

function GuestLinks({ environments }: BetaProps) {
  const m = useMessages();
  const account = useAtomValue(cloudAccountAtom);
  const accountLoaded = useAtomValue(cloudAccountLoadedAtom);
  if (accountLoaded && account === null) {
    return (
      <GroupedSection
        footer={m(msg("Share a thread with a guest who watches it live. Needs T3 Connect."))}
      >
        <GroupedRow
          title={m(msg("Guest links"))}
          detail={m(msg("Sign in"))}
          chevron
          onPress={() => openAccount()}
        />
      </GroupedSection>
    );
  }
  // Guests arrive through T3 Connect, so a policy that turns Connect off turns this off too.
  const denied = environments
    .map((target) => managedCapabilityDenial(target.serverConfig.managedPolicy, "connect", m))
    .find((denial) => denial !== undefined);
  return (
    <ServerBetaSection
      label={m(msg("Guest links"))}
      environments={environments}
      setting="guestSharingEnabled"
      deniedOn={denied}
      description={m(
        msg(
          "Share a thread with a guest who watches it live and sends messages you approve. Needs T3 Connect. Turning it off stops every guest link.",
        ),
      )}
    />
  );
}

/** One switch for every environment in the filter that offers the beta. */
function useServerBeta(
  environments: ReadonlyArray<SettingsTarget>,
  settings: ReadonlyArray<string>,
  capability?: "fastWorktreeCheckout" | "deleteOldToolCalls" | "threadGroups",
) {
  const m = useMessages();
  const targets = resolveMobileSettingsTargets(
    environments.filter(
      (target) =>
        capability === undefined ||
        target.serverConfig.environment.capabilities[capability] === true,
    ),
    null,
  );
  const [saving, setSaving] = useState(false);
  const managed = managedSettingReason(targets, settings, m);
  return {
    targets,
    managed,
    disabled:
      saving ||
      managed !== undefined ||
      !targets.every((target) =>
        readEnvironmentScope(target.environment.environmentId, AuthSettingsWriteScope),
      ),
    write: async (patch: ServerSettingsPatch) => {
      setSaving(true);
      const failures = await Promise.all(
        targets.map(async ({ environment }) => {
          const result = await runAtomCommand(
            appAtomRegistry,
            serverEnvironment.updateSettings,
            { environmentId: environment.environmentId, input: { patch } },
            { reportFailure: false },
          );
          if (result._tag === "Success") return null;
          const error = squashAtomCommandFailure(result);
          return `${environment.label}: ${error instanceof Error ? error.message : String(error)}`;
        }),
      );
      setSaving(false);
      const reasons = failures.filter((failure) => failure !== null);
      if (reasons.length > 0) {
        alert(mNow(msg("Could not save settings")), reasons.join("\n\n"));
      }
    },
  };
}

function ServerBetaSection(
  props: BetaProps & {
    readonly label: string;
    readonly setting: ServerBeta;
    readonly capability?: "fastWorktreeCheckout" | "deleteOldToolCalls" | "threadGroups";
    readonly description: string;
    /** Why it can't be turned on. Turning it off still works. */
    readonly deniedOn?: string | undefined;
    readonly children?: ReactNode;
  },
) {
  const { setting } = props;
  const m = useMessages();
  const { targets, managed, disabled, write } = useServerBeta(
    props.environments,
    [setting],
    props.capability,
  );
  if (targets.length === 0) return null;
  const value = uniformMobileSetting(targets, setting);
  const denied = value === true ? undefined : props.deniedOn;
  // Mixed and denied: the row reads on, so the only change it offers is off everywhere.
  const shown = value === null && denied !== undefined ? true : value;
  const off = targets.filter((target) => target.settings[setting] !== true);
  return (
    <GroupedSection footer={managed ?? denied ?? props.description}>
      <ToggleRow
        title={props.label}
        oneLine
        // Switching a mixed row turns the rest on.
        value={shown ?? false}
        {...(value === null
          ? {
              description: m(
                msg`Mixed · off on ${{ environments: off.map((target) => target.environment.label).join(", ") }}`,
              ),
            }
          : {})}
        disabled={disabled || (denied !== undefined && value === false)}
        onChange={(next) => void write({ [setting]: next })}
      />
      {value === false ? null : props.children}
    </GroupedSection>
  );
}

function SkippedRunsRow({ environments }: BetaProps) {
  const m = useMessages();
  const { targets, disabled, write } = useServerBeta(environments, ["workflowSkippedRunsKept"]);
  const kept = uniformMobileSetting(targets, "workflowSkippedRunsKept");
  const label = m(msg("Skipped runs kept"));
  const choices = [
    ...new Set([...WORKFLOW_SKIPPED_RUNS_CHOICES, ...(kept === null ? [] : [kept])]),
  ].sort((left, right) => left - right);
  const save = async (next: number | null) => {
    if (next === null || next === kept) return;
    // Read now: another client may have raised it since this menu opened.
    const drops = targets.some((target) => {
      const settings =
        appAtomRegistry.get(
          serverEnvironment.settingsValueAtom(target.environment.environmentId),
        ) ?? target.settings;
      return settings.workflowSkippedRunsKept > next;
    });
    if (
      drops &&
      !(await confirm({
        ...skippedRunsConfirmation(
          next,
          targets.map((target) => target.environment.label),
          mNow,
        ),
        destructive: true,
      }))
    )
      return;
    await write({ workflowSkippedRunsKept: next });
  };
  const enterCount = async () => {
    const text = await prompt({
      title: label,
      message: mNow(msg("Each workflow keeps this many.")),
      initialValue: kept === null ? "" : String(kept),
      confirmText: mNow(msg("Save")),
    });
    if (text !== undefined) await save(parseWorkflowSkippedRunsKept(text));
  };
  return (
    <ValueRow
      label={label}
      value={kept === null ? m(msg("Mixed")) : String(kept)}
      chevron="down"
      disabled={disabled}
      menu={
        <MenuOverlay
          accessibilityTitle={label}
          items={[
            ...choices.map((choice) => ({
              id: String(choice),
              title: String(choice),
              group: "kept",
              on: choice === kept,
            })),
            { id: "other", title: m(msg("Other…")), group: "other", on: false },
          ]}
          onSelect={(id) => {
            if (id === "other") void enterCount();
            else void save(Number(id));
          }}
        />
      }
    />
  );
}

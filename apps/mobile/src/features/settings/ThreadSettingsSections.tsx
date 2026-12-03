import { T, useGT } from "gt-react-native";
import { Button } from "../../components/ui/Button";
import {
  AuthSettingsWriteScope,
  isManagedSettingPath,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { useEnvironmentsWithScope } from "../../state/session";
import { AutoSettleDaysField } from "./components/AutoSettleDaysField";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import type { ComponentProps } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { DEFAULT_SERVER_SETTINGS } from "@t3tools/contracts";
import { supportsSharedSettingsSync } from "@t3tools/client-runtime/state/shared-settings";
import { AppText as Text } from "../../components/ui/AppText";
import { useEnvironments } from "../../state/environments";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { SettingsScreen } from "./components/SettingsScreen";
import { planAutoSettleSettingsSync, type AutoSettleSettings } from "./autoSettleSettingsSync";
import { useSettingsEnvironmentFilter } from "./settings-environment-filter";
import {
  managedSettingReason,
  resolveMobileSettingsTargets,
  uniformMobileSetting,
} from "./settings-scoped-server";

export function SettingsLabsRouteScreen() {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const preferences = useAtomValue(mobilePreferencesAtom);
  const decisionCardsEnabled =
    AsyncResult.isSuccess(preferences) && preferences.value.decisionCardsEnabled === true;
  const memoryEditorEnabled =
    AsyncResult.isSuccess(preferences) && preferences.value.botMemoryMarkdownEditorEnabled === true;
  const quickAddEnabled =
    AsyncResult.isSuccess(preferences) && preferences.value.scheduledTaskQuickAddEnabled === true;
  const inFlightPanelEnabled =
    AsyncResult.isSuccess(preferences) && preferences.value.inFlightPanelEnabled === true;

  return (
    <SettingsScreen title={gt("Labs")}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <MachineBetaSection
          title={gt("Linked environments")}
          icon="link"
          capability="peerLinks"
          setting="linkedEnvironmentsEnabled"
          description={gt(
            "Let agents on a machine work on your other machines, and theirs on it. Turn it on for each machine. While off, nothing new starts over a link; running tasks finish.",
          )}
        />
        <BotExceptionsInboxSection />
        <UnattendedProfileBetaSection />
        <DowntimeRecoveryBetaSection />
        <VerificationEvidenceBetaSection
          title={gt("Verification with evidence")}
          icon="checkmark.circle"
          description={gt(
            "Verify pipeline work with evidence: deterministic checks run first, then an independent checker inspects the request, sources and exact artifact before a run can report verified.",
          )}
        />
        <SettingsSection title={gt("Client")}>
          <SettingsSwitchRow
            icon="checkmark.circle"
            label={gt("Decision cards")}
            subtitle={gt(
              "Show approval and decision cards inside finished assistant messages. Choices are conversation replies only and never grant tool permissions.",
            )}
            value={decisionCardsEnabled}
            onValueChange={(value) => {
              void savePreferences({ decisionCardsEnabled: value });
            }}
          />
          <SettingsSwitchRow
            icon="doc.text"
            label={gt("Markdown memory editor")}
            subtitle={gt(
              "Edit bot MEMORY.md as structured Markdown with a preview. Off uses the plain text field.",
            )}
            value={memoryEditorEnabled}
            onValueChange={(value) => {
              void savePreferences({ botMemoryMarkdownEditorEnabled: value });
            }}
          />
          <SettingsSwitchRow
            icon="calendar.badge.clock"
            label={gt("Scheduled task quick add")}
            value={quickAddEnabled}
            onValueChange={(value) => {
              void savePreferences({ scheduledTaskQuickAddEnabled: value });
            }}
          />
          <Text className="px-4 pb-4 text-sm text-foreground-muted">
            <T>
              Show a quick-add field in the scheduled task editor that fills the draft from plain
              English or Romanian. It never saves by itself.
            </T>
          </Text>
          <SettingsSwitchRow
            icon="arrow.clockwise"
            label={gt("In-flight panel")}
            value={inFlightPanelEnabled}
            onValueChange={(value) => {
              void savePreferences({ inFlightPanelEnabled: value });
            }}
          />
          <Text className="px-4 pb-4 text-sm text-foreground-muted">
            <T>
              Show a read-only panel of running, waiting, and needs-you bot runs and threads already
              loaded on this device, without extra requests.
            </T>
          </Text>
        </SettingsSection>
        <MachineBetaSection
          title={gt("Fast worktree checkout")}
          icon="bolt.circle"
          capability="fastWorktreeCheckout"
          setting="fastWorktreeCheckout"
          description={gt(
            "On a Mac, clone new worktrees from a checkout cached in the T3 home folder instead of writing every file. Uses Git’s normal checkout when it can’t. Turning it off deletes the cache.",
          )}
        />
        <MachineBetaSection
          title={gt("Save run as procedure")}
          icon="doc.text"
          capability={null}
          setting="botSaveProcedureEnabled"
          description={gt(
            "Save a successful run as a reusable skill or a disabled routine draft. Undo removes what the save installed.",
          )}
        />
        <MachineBetaSection
          title={gt("Bot deliverables")}
          icon="doc.text"
          capability={null}
          setting="botDeliverablesEnabled"
          description={gt(
            "Index what bots produce as versioned deliverables with provenance. They stay visible to the project; a signed link is a separate, revocable step.",
          )}
        />
        <MachineBetaSection
          title={gt("GitHub event connector")}
          icon="link"
          capability={null}
          setting="botEventConnectorEnabled"
          description={gt(
            "Connect a GitHub repository's webhook events to a bot for read-only triage. The bot reviews issues, comments and pull requests; every external write needs approval.",
          )}
        />
        <MachineBetaSection
          title={gt("Bot memory provenance")}
          icon="doc.text"
          capability={null}
          setting="botMemoryProvenanceEnabled"
          description={gt(
            "Bots propose memory notes citing the run they came from instead of rewriting MEMORY.md themselves. A person reviews and accepts each note on the Bots page. SOUL.md is never modified automatically.",
          )}
        />
        <BotRunReportsBetaSection
          title={gt("Bot run reports")}
          icon="doc.text"
          description={gt(
            "Keep a structured report of every bot, scheduled task and workflow run on each machine, with quiet nothing-new runs. Reports show on the Bots page in the web app.",
          )}
        />
      </ScrollView>
    </SettingsScreen>
  );
}

function BotExceptionsInboxSection() {
  const gt = useGT();
  const preferences = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences, { reportFailure: false });
  const ready = AsyncResult.isSuccess(preferences) && !preferences.waiting;
  const enabled = AsyncResult.isSuccess(preferences)
    ? preferences.value.botExceptionsInboxEnabled === true
    : false;
  return (
    <SettingsSection title={gt("Client")}>
      <SettingsSwitchRow
        icon="tray.and.arrow.down"
        label={gt("Bot exceptions inbox")}
        subtitle={gt(
          "One inbox on the Workflows tab for what your bots need: questions, failures, and important deliveries.",
        )}
        disabled={!ready}
        value={enabled}
        onValueChange={(value) => {
          void savePreferences({ botExceptionsInboxEnabled: value });
        }}
      />
    </SettingsSection>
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
  // The page saves to all its targets, so any read-only one blocks the save.
  const canWriteSettings =
    displayTargets.length > 0 &&
    resolveMobileSettingsTargets(selectedTargets, projectMembers).every((target) =>
      writableEnvironments.has(target.environment.environmentId),
    );
  const reference = displayTargets[0] ?? null;
  const referenceSettings = reference?.settings ?? null;

  if (reference === null || referenceSettings === null) {
    return null;
  }

  const writeToAll = (
    patch: Partial<AutoSettleSettings> & {
      autoResumeLimitedThreads?: boolean;
      snoozeLimitedThreads?: boolean;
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
  const disabledFor = (...keys: string[]) =>
    disabled || managedSettingReason(displayTargets, keys) !== undefined;
  const afterDays = referenceSettings.sidebarAutoSettleAfterDays;

  return (
    <View className="gap-6">
      {!projectSelected ? (
        <SettingsSection title={gt("Usage limits")}>
          <SettingsSwitchRow
            icon="clock"
            label={gt("Resume after usage limits")}
            subtitle={gt(
              "Automatically resume threads when their usage limits reset. You can cancel auto-resume in each thread.",
            )}
            value={uniformMobileSetting(displayTargets, "autoResumeLimitedThreads")}
            disabled={disabledFor("autoResumeLimitedThreads")}
            onValueChange={(value) => writeToAll({ autoResumeLimitedThreads: value })}
          />
          <SettingsSwitchRow
            icon="clock"
            label={gt("Snooze until limits reset")}
            subtitle={gt(
              "Snooze threads until their usage limits reset. Enable auto-resume to continue the agent after the reset.",
            )}
            value={uniformMobileSetting(displayTargets, "snoozeLimitedThreads")}
            disabled={disabledFor("snoozeLimitedThreads")}
            onValueChange={(value) => writeToAll({ snoozeLimitedThreads: value })}
          />
        </SettingsSection>
      ) : null}
      <SettingsSection title={gt("Auto-settle")}>
        <SettingsSwitchRow
          icon="arrow.triangle.branch"
          label={gt("Auto-settle merged threads")}
          value={referenceSettings.sidebarAutoSettleOnMerge}
          disabled={disabledFor("sidebarAutoSettleOnMerge")}
          onValueChange={(value) => writeToAll({ sidebarAutoSettleOnMerge: value })}
        />
        <SettingsSwitchRow
          icon="clock"
          label={gt("Auto-settle inactive threads")}
          value={afterDays !== null}
          disabled={disabledFor("sidebarAutoSettleAfterDays")}
          onValueChange={(value) =>
            writeToAll({ sidebarAutoSettleAfterDays: value ? AUTO_SETTLE_DEFAULT_DAYS : null })
          }
        />
        {afterDays !== null ? (
          <View className="flex-row items-center gap-4 px-4 py-4 android:min-h-14 android:py-3">
            <View className="w-[22px] android:w-6" />
            <Text className="flex-1 text-foreground text-lg android:text-base">
              <T>Inactive days</T>
            </Text>
            <AutoSettleDaysField
              value={afterDays}
              disabled={disabledFor("sidebarAutoSettleAfterDays")}
              onValueChange={(value) => writeToAll({ sidebarAutoSettleAfterDays: value })}
            />
          </View>
        ) : null}
      </SettingsSection>
      {!props.pending && mismatches.length > 0 ? (
        <SettingsSection title={gt("Across environments")}>
          <View className="gap-3 p-4">
            <Text className="text-base text-foreground">
              <T>Auto-settle defaults differ</T>
            </Text>
            <Text className="text-sm text-foreground-muted">
              {mismatches.map((mismatch) => mismatch.label).join(", ")}
            </Text>
            <Button
              label={gt("Apply auto-settle defaults")}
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

export function WorkingSectionSettings() {
  const gt = useGT();
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const preferences = useAtomValue(mobilePreferencesAtom);
  const workingShelfEnabled =
    AsyncResult.isSuccess(preferences) && preferences.value.workingShelfEnabled !== false;

  return (
    <View className="gap-3">
      <SettingsSection title={gt("Sidebar")}>
        <SettingsSwitchRow
          icon="bolt.circle"
          label={gt("Working section")}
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
    <SettingsSection title={gt("New threads")}>
      <SettingsSwitchRow
        icon="square.and.pencil"
        label={gt("Use last project")}
        subtitle={gt("Start new threads in the last project you used on this device.")}
        value={useLastProject}
        onValueChange={(value) => {
          void savePreferences({ useLastProjectForNewThreads: value });
        }}
      />
    </SettingsSection>
  );
}

type MachineBetaSetting =
  | "linkedEnvironmentsEnabled"
  | "fastWorktreeCheckout"
  | "botMemoryProvenanceEnabled"
  | "botEventConnectorEnabled"
  | "botDeliverablesEnabled"
  | "botSaveProcedureEnabled";

/** One switch per connected machine that offers the beta, since each machine's own setting decides. */
/**
 * The verification-with-evidence toggle, per connected machine. Unlike the machine beta rows it
 * needs no server capability gate: every server decodes the setting, defaulting off.
 */
function VerificationEvidenceBetaSection({
  title,
  icon,
  description,
}: {
  readonly title: string;
  readonly icon: ComponentProps<typeof SettingsSwitchRow>["icon"];
  readonly description: string;
}) {
  const gt = useGT();
  const { environments } = useEnvironments();
  const connected = environments.filter(
    (environment) => environment.connection.phase === "connected",
  );
  const writable = useEnvironmentsWithScope(connected, AuthSettingsWriteScope);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "botVerificationEvidenceEnabled beta update",
    reportFailure: true,
  });
  if (connected.length === 0) return null;
  return (
    <View className="gap-3">
      <SettingsSection title={gt("Beta: {feature}", { feature: title })}>
        {connected.map((environment) => {
          const policy = environment.serverConfig?.managedPolicy;
          const managed = isManagedSettingPath(policy, "botVerificationEvidenceEnabled");
          return (
            <SettingsSwitchRow
              key={environment.environmentId}
              icon={icon}
              label={environment.label}
              {...(managed
                ? {
                    subtitle: gt("Managed by {organization}.", {
                      organization: policy?.organization,
                    }),
                  }
                : {})}
              value={environment.serverConfig?.settings.botVerificationEvidenceEnabled === true}
              disabled={managed || !writable.has(environment.environmentId)}
              onValueChange={(value) =>
                void updateSettings({
                  environmentId: environment.environmentId,
                  input: { patch: { botVerificationEvidenceEnabled: value } },
                })
              }
            />
          );
        })}
      </SettingsSection>
      <Text className="px-2 text-sm text-foreground-muted">{description}</Text>
    </View>
  );
}

function MachineBetaSection({
  title,
  icon,
  capability,
  setting,
  description,
}: {
  readonly title: string;
  readonly icon: ComponentProps<typeof SettingsSwitchRow>["icon"];
  readonly capability: "peerLinks" | "fastWorktreeCheckout" | null;
  readonly setting: MachineBetaSetting;
  readonly description: string;
}) {
  const gt = useGT();
  const { environments } = useEnvironments();
  const supported = environments.filter(
    (environment) =>
      environment.connection.phase === "connected" &&
      (capability === null ||
        environment.serverConfig?.environment.capabilities[capability] === true),
  );
  const writable = useEnvironmentsWithScope(supported, AuthSettingsWriteScope);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: `${setting} beta update`,
    reportFailure: true,
  });
  if (supported.length === 0) return null;
  return (
    <View className="gap-3">
      <SettingsSection title={gt("Beta: {feature}", { feature: title })}>
        {supported.map((environment) => {
          const policy = environment.serverConfig?.managedPolicy;
          const managed = isManagedSettingPath(policy, setting);
          return (
            <SettingsSwitchRow
              key={environment.environmentId}
              icon={icon}
              label={environment.label}
              {...(managed
                ? {
                    subtitle: gt("Managed by {organization}.", {
                      organization: policy?.organization,
                    }),
                  }
                : {})}
              value={environment.serverConfig?.settings[setting] === true}
              disabled={managed || !writable.has(environment.environmentId)}
              onValueChange={(value) =>
                void updateSettings({
                  environmentId: environment.environmentId,
                  input: {
                    patch:
                      setting === "linkedEnvironmentsEnabled"
                        ? { linkedEnvironmentsEnabled: value }
                        : setting === "botDeliverablesEnabled"
                          ? { botDeliverablesEnabled: value }
                          : setting === "botEventConnectorEnabled"
                            ? { botEventConnectorEnabled: value }
                            : setting === "botMemoryProvenanceEnabled"
                              ? { botMemoryProvenanceEnabled: value }
                              : setting === "botSaveProcedureEnabled"
                                ? { botSaveProcedureEnabled: value }
                                : { fastWorktreeCheckout: value },
                  },
                })
              }
            />
          );
        })}
      </SettingsSection>
      <Text className="px-2 text-sm text-foreground-muted">{description}</Text>
    </View>
  );
}

/** Run reports have no server capability gate yet; every connected machine gets a row. */
function BotRunReportsBetaSection({
  title,
  icon,
  description,
}: {
  readonly title: string;
  readonly icon: ComponentProps<typeof SettingsSwitchRow>["icon"];
  readonly description: string;
}) {
  const gt = useGT();
  const { environments } = useEnvironments();
  const connected = environments.filter(
    (environment) => environment.connection.phase === "connected",
  );
  const writable = useEnvironmentsWithScope(connected, AuthSettingsWriteScope);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "botRunReportsEnabled beta update",
    reportFailure: true,
  });
  if (connected.length === 0) return null;
  return (
    <View className="gap-3">
      <SettingsSection title={gt("Beta: {feature}", { feature: title })}>
        {connected.map((environment) => {
          const policy = environment.serverConfig?.managedPolicy;
          const managed = isManagedSettingPath(policy, "botRunReportsEnabled");
          return (
            <SettingsSwitchRow
              key={environment.environmentId}
              icon={icon}
              label={environment.label}
              {...(managed
                ? {
                    subtitle: gt("Managed by {organization}.", {
                      organization: policy?.organization,
                    }),
                  }
                : {})}
              value={environment.serverConfig?.settings.botRunReportsEnabled === true}
              disabled={managed || !writable.has(environment.environmentId)}
              onValueChange={(value) =>
                void updateSettings({
                  environmentId: environment.environmentId,
                  input: { patch: { botRunReportsEnabled: value } },
                })
              }
            />
          );
        })}
      </SettingsSection>
      <Text className="px-2 text-sm text-foreground-muted">{description}</Text>
    </View>
  );
}

/** Recovery after downtime: no capability gate, since older servers simply ignore the setting. */
function DowntimeRecoveryBetaSection() {
  const gt = useGT();
  const { environments } = useEnvironments();
  const connected = environments.filter(
    (environment) =>
      environment.connection.phase === "connected" && environment.serverConfig !== null,
  );
  const writable = useEnvironmentsWithScope(connected, AuthSettingsWriteScope);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "botDowntimeRecoveryEnabled beta update",
    reportFailure: true,
  });
  if (connected.length === 0) return null;
  return (
    <View className="gap-3">
      <SettingsSection title={gt("Beta: {feature}", { feature: gt("Downtime recovery") })}>
        {connected.map((environment) => {
          const policy = environment.serverConfig?.managedPolicy;
          const managed = isManagedSettingPath(policy, "botDowntimeRecoveryEnabled");
          return (
            <SettingsSwitchRow
              key={environment.environmentId}
              icon="arrow.clockwise"
              label={environment.label}
              {...(managed
                ? {
                    subtitle: gt("Managed by {organization}.", {
                      organization: policy?.organization,
                    }),
                  }
                : {})}
              value={environment.serverConfig?.settings.botDowntimeRecoveryEnabled === true}
              disabled={managed || !writable.has(environment.environmentId)}
              onValueChange={(value) =>
                void updateSettings({
                  environmentId: environment.environmentId,
                  input: { patch: { botDowntimeRecoveryEnabled: value } },
                })
              }
            />
          );
        })}
      </SettingsSection>
      <Text className="px-2 text-sm text-foreground-muted">
        {gt(
          "When this server restarts after downtime, missed scheduled tasks are listed once in Scheduled tasks so you can resume the last occurrence by hand. Nothing ever replays a backlog on its own.",
        )}
      </Text>
    </View>
  );
}

/** Unattended-work guardrails: no capability gate, since older servers simply ignore the setting. */
function UnattendedProfileBetaSection() {
  const gt = useGT();
  const { environments } = useEnvironments();
  const connected = environments.filter(
    (environment) =>
      environment.connection.phase === "connected" && environment.serverConfig !== null,
  );
  const writable = useEnvironmentsWithScope(connected, AuthSettingsWriteScope);
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "botUnattendedProfileEnabled beta update",
    reportFailure: true,
  });
  if (connected.length === 0) return null;
  return (
    <View className="gap-3">
      <SettingsSection title={gt("Beta: {feature}", { feature: gt("Unattended work profile") })}>
        {connected.map((environment) => {
          const policy = environment.serverConfig?.managedPolicy;
          const managed = isManagedSettingPath(policy, "botUnattendedProfileEnabled");
          return (
            <SettingsSwitchRow
              key={environment.environmentId}
              icon="checkmark.circle"
              label={environment.label}
              {...(managed
                ? {
                    subtitle: gt("Managed by {organization}.", {
                      organization: policy?.organization,
                    }),
                  }
                : {})}
              value={environment.serverConfig?.settings.botUnattendedProfileEnabled === true}
              disabled={managed || !writable.has(environment.environmentId)}
              onValueChange={(value) =>
                void updateSettings({
                  environmentId: environment.environmentId,
                  input: { patch: { botUnattendedProfileEnabled: value } },
                })
              }
            />
          );
        })}
      </SettingsSection>
      <Text className="px-2 text-sm text-foreground-muted">
        {gt(
          "Adds unattended-work guardrails to bot profiles: read-only integration access, least-privilege identity, and measurable run, duration, and concurrency limits.",
        )}
      </Text>
    </View>
  );
}

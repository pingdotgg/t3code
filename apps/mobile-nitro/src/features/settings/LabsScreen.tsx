import { backgroundCompactionDescription } from "@t3tools/client-runtime/contract-labels";
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
  type AgentFeedbackMode,
  AuthSettingsWriteScope,
  type EnvironmentId,
  isManagedSettingPath,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { Platform } from "nitro-ui-core";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { environmentPresentations } from "../../state/environments.ts";

import {
  preferencesAtom,
  preferencesLoadedAtom,
  savePreferences,
} from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { formatCompactSync } from "@t3tools/client-runtime/rpc";
import { environmentSession, serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { useSafeArea } from "../../ui/safeArea.ts";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { ChoiceRow, Note, SettingsPage, ToggleRow } from "./controls.tsx";

interface LabsEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly config: EnvironmentServerConfig;
}

type MachineBetaSetting =
  | "fastWorktreeCheckout"
  | "threadGroupsEnabled"
  | "backgroundCompactionEnabled";

const AGENT_FEEDBACK_CHOICES: ReadonlyArray<{
  readonly mode: AgentFeedbackMode;
  readonly title: string;
  readonly description: string;
}> = [
  { mode: "off", title: msg("Off"), description: msg("Agents send no feedback to the T3 team.") },
  {
    mode: "on-request",
    title: msg("When I ask"),
    description: msg("When you ask, you see a short report and send it if you approve."),
  },
  {
    mode: "auto",
    title: msg("Automatic"),
    description: msg("Agents also report T3 Code problems they hit on their own."),
  },
];

const updateSettings = (environmentId: EnvironmentId, patch: ServerSettingsPatch) =>
  void runAtomCommand(appAtomRegistry, serverEnvironment.updateSettings, {
    environmentId,
    input: { patch },
  });

function useConnectedEnvironments(): ReadonlyArray<LabsEnvironment> {
  const presentations = useAtomValue(environmentPresentations.presentationsAtom);
  const environments: LabsEnvironment[] = [];
  for (const [environmentId, presentation] of presentations) {
    if (presentation.connection.phase !== "connected" || presentation.serverConfig === null) {
      continue;
    }
    environments.push({
      environmentId,
      label: presentation.entry.target.label,
      config: presentation.serverConfig,
    });
  }
  return environments;
}

/** apps/mobile's Labs page: per-machine betas, each machine's own setting deciding. */
export function LabsScreen() {
  const loaded = useAtomValue(preferencesLoadedAtom);
  const accepted = useAtomValue(preferencesAtom, (prefs) => prefs.labsWarningAccepted);
  return loaded && !accepted ? <LabsWarning /> : <LabsSettings />;
}

/** Shown until accepted once, so nobody turns on a Labs feature without knowing it is unfinished. */
function LabsWarning() {
  const m = useMessages();
  const theme = useTheme();
  const insets = useSafeArea("bottom");
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <ScrollPage gap={36} paddingTop={32} paddingBottom={24} paddingHorizontal={32}>
        <View key="header" layout={{ alignItems: "center", gap: 20 }}>
          <Icon name="flask" size={44} color={theme.warningForeground} />
          <Text
            fontSize={24}
            fontWeight="bold"
            color={theme.foreground}
            textAlign="center"
            numberOfLines={0}
          >
            {m(msg("Labs features are not stable"))}
          </Text>
        </View>
        <View key="points" layout={{ gap: 24 }}>
          <LabsWarningPoint
            icon="hammer"
            title={m(msg("Still being built"))}
            body={m(msg("Features here can change or go away in any update."))}
          />
          <LabsWarningPoint
            icon="exclamationmark.triangle"
            title={m(msg("Things can break"))}
            body={m(msg("Some act on your threads and machines, so expect rough edges."))}
          />
          <LabsWarningPoint
            icon="slider.horizontal.3"
            title={m(msg("You stay in control"))}
            body={m(
              msg("Turn on only what you want to try. You can turn any of them off here later."),
            )}
          />
        </View>
      </ScrollPage>
      <View
        layout={{
          paddingTop: 12,
          paddingLeft: 24,
          paddingRight: 24,
          paddingBottom: Math.max(insets.bottom, 18) + 6,
        }}
      >
        <Button
          tone="primary"
          fullWidth
          label={m(msg("I understand"))}
          onPress={() => void savePreferences({ labsWarningAccepted: true })}
        />
      </View>
    </View>
  );
}

function LabsWarningPoint(props: {
  readonly icon: string;
  readonly title: string;
  readonly body: string;
}) {
  const theme = useTheme();
  return (
    <View layout={{ flexDirection: "row", gap: 16 }}>
      <Icon name={props.icon} size={26} color={theme.primaryText} />
      <View layout={{ flex: 1, gap: 2 }}>
        <Text fontSize={16} fontWeight="medium" color={theme.foreground} numberOfLines={0}>
          {props.title}
        </Text>
        <Text fontSize={16} color={theme.secondary} numberOfLines={0}>
          {props.body}
        </Text>
      </View>
    </View>
  );
}

function CompactSyncDetails({ environmentId, label }: LabsEnvironment) {
  const m = useMessages();
  const snapshot = useAtomValue(environmentSession.compactSyncSnapshotAtom(environmentId));
  return <Note>{`${label} · ${formatCompactSync(snapshot, m)}`}</Note>;
}

function LabsSettings() {
  const m = useMessages();
  const groupTint = useAtomValue(preferencesAtom, (prefs) => prefs.sidebarThreadGroupTint);
  const boringSidebarEnabled = useAtomValue(preferencesAtom, (prefs) => prefs.boringSidebarEnabled);
  const compactSyncEnabled = useAtomValue(preferencesAtom, (prefs) => prefs.compactSyncEnabled);
  const environments = useConnectedEnvironments();
  const threadGroups = environments.filter(
    (entry) => entry.config.environment.capabilities.threadGroups,
  );
  const fastCheckout = environments.filter(
    (entry) => entry.config.environment.capabilities.fastWorktreeCheckout === true,
  );
  const feedback = environments.filter(
    (entry) => entry.config.environment.capabilities.agentFeedback === true,
  );
  return (
    <SettingsPage>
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
      <GroupedSection
        key="connection"
        title={m(msg("Connection"))}
        footer={m(
          msg(
            "Use less data when syncing with your machines. Takes effect the next time the app connects.",
          ),
        )}
      >
        <ToggleRow
          title={m(msg("Compact sync"))}
          value={compactSyncEnabled}
          onChange={(value) => void savePreferences({ compactSyncEnabled: value })}
        />
      </GroupedSection>
      {compactSyncEnabled &&
        environments.map((environment) => (
          <CompactSyncDetails key={environment.environmentId} {...environment} />
        ))}
      {threadGroups.length === 0 ? null : (
        <GroupedSection
          key="groups"
          title={m(msg`Beta: ${{ feature: m(msg("Thread groups")) }}`)}
          footer={m(
            Platform.OS === "ios"
              ? msg(
                  "Long-press a thread. Choose More → Add to group, or More → Group if already grouped. Forks and agent-started threads join automatically. Subagents stay separate.",
                )
              : msg(
                  "Long-press a thread. Under More (then Organize if shown), choose Add to group or Move to group. Forks and agent-started threads join automatically. Subagents stay separate.",
                ),
          )}
        >
          {threadGroups.map((entry) => (
            <MachineBetaRow
              key={entry.environmentId}
              environment={entry}
              setting="threadGroupsEnabled"
            />
          ))}
        </GroupedSection>
      )}
      {fastCheckout.length === 0 ? null : (
        <GroupedSection
          key="checkout"
          title={m(msg`Beta: ${{ feature: m(msg("Fast worktree checkout")) }}`)}
          footer={m(
            msg(
              "On a Mac, clone new worktrees from a checkout cached in the T3 home folder instead of writing every file. Uses Git’s normal checkout when it can’t. Turning it off deletes the cache.",
            ),
          )}
        >
          {fastCheckout.map((entry) => (
            <MachineBetaRow
              key={entry.environmentId}
              environment={entry}
              setting="fastWorktreeCheckout"
            />
          ))}
        </GroupedSection>
      )}
      {environments.length === 0 ? null : (
        <GroupedSection
          key="compaction"
          title={m(msg`Beta: ${{ feature: m(msg("Background compaction")) }}`)}
          footer={m(backgroundCompactionDescription)}
        >
          {environments.map((entry) => (
            <MachineBetaRow
              key={entry.environmentId}
              environment={entry}
              setting="backgroundCompactionEnabled"
            />
          ))}
        </GroupedSection>
      )}
      {feedback.map((entry) => (
        <AgentFeedbackSection
          key={`feedback:${entry.environmentId}`}
          environment={entry}
          single={feedback.length === 1}
        />
      ))}
      {feedback.length === 0 ? null : (
        <Note key="feedback-note">
          {m(
            msg(
              "Reports go to the T3 team. A report you ask for is shown to you first in a card, with an outline of recent turns. Turn on Include the conversation there to add the messages of the turns the report is about.",
            ),
          )}
        </Note>
      )}
      {environments.length === 0 ? (
        <Note key="empty">{m(msg("Connect an environment to try its betas."))}</Note>
      ) : null}
    </SettingsPage>
  );
}

function MachineBetaRow(props: {
  readonly environment: LabsEnvironment;
  readonly setting: MachineBetaSetting;
}) {
  const { environment, setting } = props;
  const m = useMessages();
  const writable = useEnvironmentScope(environment.environmentId, AuthSettingsWriteScope);
  const policy = environment.config.managedPolicy;
  const managed = isManagedSettingPath(policy, setting);
  return (
    <ToggleRow
      title={environment.label}
      {...(managed
        ? {
            description: m(msg`Managed by ${{ organization: policy?.organization }}.`),
          }
        : {})}
      value={environment.config.settings[setting] === true}
      disabled={managed || !writable}
      onChange={(value) => updateSettings(environment.environmentId, { [setting]: value })}
    />
  );
}

function AgentFeedbackSection(props: {
  readonly environment: LabsEnvironment;
  readonly single: boolean;
}) {
  const { environment } = props;
  const m = useMessages();
  const writable = useEnvironmentScope(environment.environmentId, AuthSettingsWriteScope);
  const policy = environment.config.managedPolicy;
  const managed = isManagedSettingPath(policy, "agentFeedback");
  const mode = environment.config.settings.agentFeedback.mode;
  return (
    <GroupedSection
      title={
        props.single
          ? m(msg("Beta: Agent feedback"))
          : m(msg`Beta: Agent feedback · ${{ label: environment.label }}`)
      }
      {...(managed
        ? { footer: m(msg`Managed by ${{ organization: policy?.organization }}.`) }
        : {})}
    >
      {AGENT_FEEDBACK_CHOICES.map((choice) => (
        <ChoiceRow
          key={choice.mode}
          title={m(choice.title)}
          description={m(choice.description)}
          selected={mode === choice.mode}
          disabled={managed || !writable}
          onPress={() =>
            updateSettings(environment.environmentId, { agentFeedback: { mode: choice.mode } })
          }
        />
      ))}
    </GroupedSection>
  );
}

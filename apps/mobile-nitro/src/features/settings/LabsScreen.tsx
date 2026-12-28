import { backgroundCompactionDescription } from "@t3tools/client-runtime/contract-labels";
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import type { ServerSettingsPatch } from "@t3tools/contracts/settings";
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
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { Note, SettingsPage, ToggleRow } from "./controls.tsx";
import { TandemCursorSections } from "./TandemCursorSections.tsx";

interface LabsEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly config: EnvironmentServerConfig;
}

type MachineBetaSetting =
  | "fastWorktreeCheckout"
  | "deleteOldToolCalls"
  | "threadGroupsEnabled"
  | "backgroundCompactionEnabled"
  | "enableDesktopControl"
  | "desktopControlCarefulVoice"
  | "desktopControlRealtimeVoice"
  | "tandemMemoryEnabled"
  | "tandemAnswerOnScreen";

const updateSettings = (environmentId: EnvironmentId, patch: ServerSettingsPatch) =>
  runAtomCommand(appAtomRegistry, serverEnvironment.updateSettings, {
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
  const m = useMessages();
  const preferencesLoaded = useAtomValue(preferencesLoadedAtom);
  const noticeDismissed = useAtomValue(preferencesAtom, (prefs) => prefs.labsWarningAccepted);
  const groupTint = useAtomValue(preferencesAtom, (prefs) => prefs.sidebarThreadGroupTint);
  const boringSidebarEnabled = useAtomValue(preferencesAtom, (prefs) => prefs.boringSidebarEnabled);
  const foldBackgroundUpdates = useAtomValue(
    preferencesAtom,
    (prefs) => prefs.foldBackgroundUpdates,
  );
  const environments = useConnectedEnvironments();
  const threadGroups = environments.filter(
    (entry) => entry.config.environment.capabilities.threadGroups,
  );
  const fastCheckout = environments.filter(
    (entry) => entry.config.environment.capabilities.fastWorktreeCheckout === true,
  );
  const desktopControl = environments.filter(
    (entry) => entry.config.featureFlags?.desktopControl === true,
  );
  const tandemOn = desktopControl.filter((entry) => entry.config.settings.enableDesktopControl);
  const oldToolCalls = environments.filter(
    (entry) => entry.config.environment.capabilities.deleteOldToolCalls === true,
  );
  return (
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
      <GroupedSection
        key="chat"
        title={m(msg("Chat"))}
        footer={m(
          msg(
            "Fold short subagent and pull request updates once a newer reply replaces them. Expand the work duration to see them again.",
          ),
        )}
      >
        <ToggleRow
          title={m(msg("Fold background updates"))}
          value={foldBackgroundUpdates}
          onChange={(value) => void savePreferences({ foldBackgroundUpdates: value })}
        />
      </GroupedSection>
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
              "On Windows and Linux, prepares a new thread’s worktree while you type. If you don’t send, it’s deleted after five minutes. On a Mac, clones new worktrees from a cached checkout, which is deleted when you turn this off.",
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
      {desktopControl.length === 0 ? null : (
        <GroupedSection
          key="desktop-control"
          title={m(msg`Beta: ${{ feature: m(msg("Desktop control")) }}`)}
          footer={m(
            msg(
              "Your agents can see this Mac's screen, use it with their own cursor, and draw on it to show you things, without asking first. Screenshots go to the thread's model provider, and to the actor model's provider when one is set. On the Mac, press Escape twice, the Stop button or Control-Option-Escape to stop an agent. Set up clicking by description and the actor and planner models in Settings on web or desktop.",
            ),
          )}
        >
          {desktopControl.map((entry) => (
            <MachineBetaRow
              key={entry.environmentId}
              environment={entry}
              setting="enableDesktopControl"
            />
          ))}
        </GroupedSection>
      )}
      {tandemOn.length === 0 ? null : (
        <GroupedSection
          key="desktop-control-careful-voice"
          title={m(msg("Tandem: wait for finished sentences"))}
          footer={m(
            msg(
              'When you talk to the pill, it sends only finished sentences, after you pause. It waits longer after "um", "and" or a comma. Press Return or the send button to send right away. Tandem starts on its best guess while you\'re still talking and adjusts as the rest arrives. If it can\'t guess yet, it waits quietly, and asks a short question once you\'ve been quiet for a few seconds.',
            ),
          )}
        >
          {tandemOn.map((entry) => (
            <MachineBetaRow
              key={entry.environmentId}
              environment={entry}
              setting="desktopControlCarefulVoice"
            />
          ))}
        </GroupedSection>
      )}
      {tandemOn.length === 0 ? null : (
        <GroupedSection
          key="desktop-control-realtime-voice"
          title={m(msg("Tandem: real-time voice (experimental)"))}
          footer={m(
            msg("Tandem starts on your words while you speak. Sends wait until you finish."),
          )}
        >
          {tandemOn.map((entry) => (
            <MachineBetaRow
              key={entry.environmentId}
              environment={entry}
              setting="desktopControlRealtimeVoice"
            />
          ))}
        </GroupedSection>
      )}
      {tandemOn.map((entry) => (
        <TandemCursorSections
          key={`tandem-cursor-${entry.environmentId}`}
          environmentId={entry.environmentId}
          label={entry.label}
          config={entry.config}
          onUpdate={updateSettings}
        />
      ))}
      {desktopControl.length === 0 ? null : (
        <GroupedSection
          key="tandem-answer-on-screen"
          title={m(msg("Tandem answers on screen"))}
          footer={m(
            msg(
              "When you ask the pill about something on your screen, the answer is written on a glass card right beside it, and the pill shows a short title. Short answers to general questions stay under the pill.",
            ),
          )}
        >
          {desktopControl.map((entry) => (
            <MachineBetaRow
              key={entry.environmentId}
              environment={entry}
              setting="tandemAnswerOnScreen"
            />
          ))}
        </GroupedSection>
      )}
      {desktopControl.length === 0 ? null : (
        <GroupedSection
          key="tandem-memory"
          title={m(msg("Tandem memory"))}
          footer={m(
            msg(
              "Agents using Tandem read a short note about this Mac when they start, and add to it as they learn, such as which browser you use or a faster shortcut. Read and edit the note in Settings on web or desktop.",
            ),
          )}
        >
          {desktopControl.map((entry) => (
            <MachineBetaRow
              key={entry.environmentId}
              environment={entry}
              setting="tandemMemoryEnabled"
            />
          ))}
        </GroupedSection>
      )}
      {oldToolCalls.length === 0 ? null : (
        <GroupedSection
          key="old-tool-calls"
          title={m(msg`Beta: ${{ feature: m(msg("Delete old tool calls")) }}`)}
          footer={m(
            msg(
              "Permanently delete tool calls and reasoning after a subagent is idle for 2 days or another thread for 30 days, and long tool input and output from before a compaction after 2 days. Messages and answers stay. Runs only when the database is over 1 GiB.",
            ),
          )}
        >
          {oldToolCalls.map((entry) => (
            <MachineBetaRow
              key={entry.environmentId}
              environment={entry}
              setting="deleteOldToolCalls"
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
      {environments.length === 0 ? (
        <Note key="empty">{m(msg("Connect an environment to try its betas."))}</Note>
      ) : null}
    </SettingsPage>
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
        accessibilityTitle={m(msg("Dismiss"))}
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
      onChange={(value) => {
        const patch: ServerSettingsPatch =
          value && setting === "desktopControlRealtimeVoice"
            ? { desktopControlRealtimeVoice: true, desktopControlCarefulVoice: false }
            : value && setting === "desktopControlCarefulVoice"
              ? { desktopControlCarefulVoice: true, desktopControlRealtimeVoice: false }
              : { [setting]: value };
        updateSettings(environment.environmentId, patch);
      }}
    />
  );
}

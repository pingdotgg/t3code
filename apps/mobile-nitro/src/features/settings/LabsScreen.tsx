import { backgroundCompactionDescription } from "@t3tools/client-runtime/contract-labels";
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import {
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
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { Button } from "../../ui/Button.tsx";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { useFloatingBottom } from "../../ui/bottomInsets.ts";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { Note, SettingsPage, ToggleRow } from "./controls.tsx";

interface LabsEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly config: EnvironmentServerConfig;
}

type MachineBetaSetting =
  | "fastWorktreeCheckout"
  | "threadGroupsEnabled"
  | "backgroundCompactionEnabled"
  | "enableDesktopControl"
  | "desktopControlCarefulVoice"
  | "tandemMemoryEnabled"
  | "tandemAnswerOnScreen"
  | "mcpGatewayEnabled";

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
  const footerBottom = useFloatingBottom(6, 18);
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
          paddingBottom: footerBottom,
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

function LabsSettings() {
  const m = useMessages();
  const groupTint = useAtomValue(preferencesAtom, (prefs) => prefs.sidebarThreadGroupTint);
  const boringSidebarEnabled = useAtomValue(preferencesAtom, (prefs) => prefs.boringSidebarEnabled);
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
      {desktopControl.length === 0 ? null : (
        <GroupedSection
          key="tandem-answer-on-screen"
          title={m(msg`Beta: ${{ feature: m(msg("Tandem answers on screen")) }}`)}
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
          title={m(msg`Beta: ${{ feature: m(msg("Tandem memory")) }}`)}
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
      {environments.length === 0 ? null : (
        <GroupedSection
          key="mcp-gateway"
          title={m(msg`Beta: ${{ feature: m(msg("MCP gateway")) }}`)}
          footer={m(
            msg(
              "T3 Code handles HTTP MCP sign-in. Sign in again here if you signed in elsewhere. Once T3 Code knows the tools, Claude starts command servers on first use. To start a server every session, use Settings → Tools. Changes apply when the agent restarts.",
            ),
          )}
        >
          {environments.map((entry) => (
            <MachineBetaRow
              key={entry.environmentId}
              environment={entry}
              setting="mcpGatewayEnabled"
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

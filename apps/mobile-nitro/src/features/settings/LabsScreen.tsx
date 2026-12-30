import { backgroundCompactionDescription } from "@t3tools/client-runtime/contract-labels";
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import {
  hiddenSettingInUse,
  hiddenSettingsTitle,
  hiddenSettingsVisible,
} from "@t3tools/client-runtime/hidden-settings";
import { PING_FEATURE_SWITCHES } from "@t3tools/client-runtime/ping-features";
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
import { ActionRow, Note, SettingsPage, ToggleRow } from "./controls.tsx";

interface LabsEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly config: EnvironmentServerConfig;
}

type MachineBetaSetting =
  | "deleteOldToolCalls"
  | "threadGroupsEnabled"
  | "backgroundCompactionEnabled"
  | "enableDesktopControl";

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
  const environments = useConnectedEnvironments();
  const threadGroups = environments.filter(
    (entry) => entry.config.environment.capabilities.threadGroups,
  );
  const desktopControl = environments.filter(
    (entry) => entry.config.featureFlags?.desktopControl === true,
  );
  const oldToolCalls = environments.filter(
    (entry) => entry.config.environment.capabilities.deleteOldToolCalls === true,
  );
  return (
    <SettingsPage>
      {preferencesLoaded && !noticeDismissed ? <LabsNotice key="labs-notice" /> : null}
      {/* First, so opening Labs with the search phrase shows it without scrolling. */}
      <HiddenSettingsSection key="hidden" />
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
      {desktopControl.length === 0 ? null : (
        <GroupedSection
          key="desktop-control"
          title={m(msg`Beta: ${{ feature: m(msg("Tandem")) }}`)}
          footer={m(
            msg(
              "Your agents can see this Mac's screen, use it with their own cursor, and draw on it to show you things, without asking first. Screenshots go to the thread's model provider, and to the actor model's provider when one is set. On the Mac, press Escape twice, the Stop button or Control-Option-Escape to stop an agent. Once it's on, Tandem's settings are in Settings → Tandem.",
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
      {environments.map((entry) => (
        <PingFeaturesSection key={`ping-${entry.environmentId}`} environment={entry} />
      ))}
      {environments.length === 0 ? (
        <Note key="empty">{m(msg("Connect an environment to try its betas."))}</Note>
      ) : null}
    </SettingsPage>
  );
}

function HiddenSettingsSection() {
  const m = useMessages();
  const preferences = useAtomValue(preferencesAtom);
  if (!hiddenSettingsVisible(preferences)) return null;
  return (
    <GroupedSection
      title={m(hiddenSettingsTitle)}
      footer={m(
        msg(
          "Fold short subagent and pull request updates once a newer reply replaces them. Expand the work duration to see them again.",
        ),
      )}
    >
      <ToggleRow
        title={m(msg("Fold background updates"))}
        value={preferences.foldBackgroundUpdates}
        onChange={(foldBackgroundUpdates) => void savePreferences({ foldBackgroundUpdates })}
      />
      {hiddenSettingInUse(preferences) ? null : (
        <ActionRow
          icon="eye.slash"
          title={m(msg("Hide again"))}
          onPress={() => void savePreferences({ hiddenSettingsUnlocked: false })}
        />
      )}
    </GroupedSection>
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

/** A switch for each Ping feature on one machine, off until turned on. */
function PingFeaturesSection({ environment }: { readonly environment: LabsEnvironment }) {
  const m = useMessages();
  const writable = useEnvironmentScope(environment.environmentId, AuthSettingsWriteScope);
  const policy = environment.config.managedPolicy;
  return (
    <GroupedSection title={m(msg`Ping on ${{ machine: environment.label }}`)}>
      {PING_FEATURE_SWITCHES.map(({ feature, title, description }) => {
        const managed = isManagedSettingPath(policy, `pingFeatures.${feature}`);
        return (
          <ToggleRow
            key={feature}
            title={m(title)}
            description={
              managed
                ? m(msg`Managed by ${{ organization: policy?.organization }}.`)
                : m(description)
            }
            value={environment.config.settings.pingFeatures[feature]}
            disabled={managed || !writable}
            onChange={(value) => {
              updateSettings(environment.environmentId, { pingFeatures: { [feature]: value } });
            }}
          />
        );
      })}
    </GroupedSection>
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
        updateSettings(environment.environmentId, { [setting]: value });
      }}
    />
  );
}

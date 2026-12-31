import { backgroundCompactionDescription } from "@t3tools/client-runtime/contract-labels";
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import {
  hiddenSettingInUse,
  hiddenSettingsTitle,
  hiddenSettingsVisible,
} from "@t3tools/client-runtime/hidden-settings";
import {
  remoteDesktopDescription,
  remoteDesktopHostNote,
} from "@t3tools/client-runtime/remote-desktop";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import {
  requiredScopesForServerSettingsPatch,
  type ServerSettingsPatch,
} from "@t3tools/contracts/settings";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { environmentPresentations } from "../../state/environments.ts";
import {
  preferencesAtom,
  preferencesLoadedAtom,
  savePreferences,
} from "../../state/preferences.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { environmentSession, serverEnvironment, sessionHasScope } from "../../state/server.ts";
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
  | "remoteDesktop";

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
  const oldToolCalls = environments.filter(
    (entry) => entry.config.environment.capabilities.deleteOldToolCalls === true,
  );
  // A machine that stopped sharing its desktop while this is on stays listed, to turn it off.
  const remoteDesktop = environments.filter(
    (entry) =>
      entry.config.environment.capabilities.remoteDesktop === true ||
      entry.config.settings.remoteDesktop,
  );
  // One note for each kind of host listed.
  const remoteDesktopHostNotes = new Set(
    remoteDesktop
      .map((entry) => remoteDesktopHostNote(entry.config.environment.platform.os, m))
      .filter((note) => note !== null),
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
          footer={m(msg("Group related threads together by long-pressing any thread."))}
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
      {oldToolCalls.length === 0 ? null : (
        <GroupedSection
          key="old-tool-calls"
          title={m(msg`Beta: ${{ feature: m(msg("Delete old tool calls")) }}`)}
          footer={m(msg("Permanently delete outdated tool calls from old threads."))}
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
      {remoteDesktop.length === 0 ? null : (
        <GroupedSection
          key="remote-desktop"
          title={m(msg`Beta: ${{ feature: m(msg("Remote desktop")) }}`)}
          footer={[m(remoteDesktopDescription), ...remoteDesktopHostNotes].join(" ")}
        >
          {remoteDesktop.map((entry) => (
            <MachineBetaRow key={entry.environmentId} environment={entry} setting="remoteDesktop" />
          ))}
        </GroupedSection>
      )}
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
      footer={m(msg("Collapse short subagent and PR updates once a newer reply arrives."))}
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

function MachineBetaRow(props: {
  readonly environment: LabsEnvironment;
  readonly setting: MachineBetaSetting;
}) {
  const { environment, setting } = props;
  const m = useMessages();
  const value = environment.config.settings[setting] === true;
  // The scopes the host asks of this change, which differ by setting and by direction.
  const permitted = useAtomValue(
    environmentSession.sessionStateAtom(environment.environmentId),
    (session) =>
      requiredScopesForServerSettingsPatch({ [setting]: !value }).every((scope) =>
        sessionHasScope(session, scope),
      ),
  );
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
      value={value}
      disabled={managed || !permitted}
      onChange={(next) => updateSettings(environment.environmentId, { [setting]: next })}
    />
  );
}

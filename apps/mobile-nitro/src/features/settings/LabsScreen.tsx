import { guestLinksDescription } from "@t3tools/client-runtime/state/guest-share";
import {
  backgroundCompactionDescription,
  managedCapabilityDenial,
} from "@t3tools/client-runtime/contract-labels";
import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentServerConfig } from "@t3tools/client-runtime/connection";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { isManagedSettingPath } from "@t3tools/contracts/managedPolicy";
import type { ServerSettingsPatch } from "@t3tools/contracts/settings";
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
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { Note, SettingsPage, ToggleRow } from "./controls.tsx";

interface LabsEnvironment {
  readonly environmentId: EnvironmentId;
  readonly label: string;
  readonly config: EnvironmentServerConfig;
}

type MachineBetaSetting =
  | "guestSharingEnabled"
  | "deleteOldToolCalls"
  | "threadGroupsEnabled"
  | "backgroundCompactionEnabled";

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
  return (
    <SettingsPage>
      {preferencesLoaded && !noticeDismissed ? <LabsNotice key="labs-notice" /> : null}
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
      {environments.length === 0 ? null : (
        <GroupedSection
          key="guest-links"
          title={m(msg`Beta: ${{ feature: m(msg("Guest links")) }}`)}
          footer={m(guestLinksDescription)}
        >
          {environments.map((entry) => (
            <MachineBetaRow
              key={entry.environmentId}
              environment={entry}
              setting="guestSharingEnabled"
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
      {environments.length === 0 ? (
        <Note key="empty">{m(msg("Connect an environment to try its betas."))}</Note>
      ) : null}
      <ReallyEarlySection key="really-early" />
    </SettingsPage>
  );
}

function ReallyEarlySection() {
  const m = useMessages();
  const foldBackgroundUpdates = useAtomValue(
    preferencesAtom,
    (prefs) => prefs.foldBackgroundUpdates,
  );
  return (
    <GroupedSection
      title={m(msg("REALLY EARLY BE WARNED"))}
      footer={m(msg("Collapse short subagent and PR updates once a newer reply arrives."))}
    >
      <ToggleRow
        title={m(msg("Fold background updates"))}
        value={foldBackgroundUpdates}
        onChange={(value) => void savePreferences({ foldBackgroundUpdates: value })}
      />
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
  const writable = useEnvironmentScope(environment.environmentId, AuthSettingsWriteScope);
  const policy = environment.config.managedPolicy;
  const enabled = environment.config.settings[setting] === true;
  const denial = isManagedSettingPath(policy, setting)
    ? m(msg`Managed by ${{ organization: policy?.organization }}.`)
    : setting === "guestSharingEnabled" && !enabled
      ? managedCapabilityDenial(policy, "connect", m)
      : undefined;
  return (
    <ToggleRow
      title={environment.label}
      {...(denial === undefined ? {} : { description: denial })}
      value={enabled}
      disabled={denial !== undefined || !writable}
      onChange={(value) => updateSettings(environment.environmentId, { [setting]: value })}
    />
  );
}

import { useAtomValue } from "@effect/atom-react";
import {
  backgroundCompactionDescription,
  deleteOldToolCallsConfirmation,
  managedCapabilityDenial,
} from "@t3tools/client-runtime/contract-labels";
import { msg } from "gt-i18n";
import { Text, View } from "nitro-ui-renderer";
import type { ComponentProps } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { cloudAccountAtom, cloudAccountLoadedAtom } from "../../state/cloud.ts";
import {
  preferencesAtom,
  preferencesLoadedAtom,
  savePreferences,
} from "../../state/preferences.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { confirm } from "../../ui/uikit.ts";
import { Note, SettingsPage, ToggleRow, ValueRow } from "./controls.tsx";
import { SettingsFilterBar } from "./EnvironmentPicker.tsx";
import { SettingSwitch } from "./SettingSwitch.tsx";
import { openAccount } from "./T3ConnectProfilePage.tsx";
import { type ScopedSettings, useScopedSettingsTargets } from "./useScopedSettingsTargets.ts";

/** apps/mobile's Labs page: one switch per beta for the environments in the filter. */
export function LabsScreen() {
  const m = useMessages();
  const preferencesLoaded = useAtomValue(preferencesLoadedAtom);
  const noticeDismissed = useAtomValue(preferencesAtom, (prefs) => prefs.labsWarningAccepted);
  const page = useScopedSettingsTargets();
  return (
    <View layout={{ flex: 1 }}>
      <SettingsFilterBar title={m(msg("Labs"))} />
      <SettingsPage>
        {preferencesLoaded && !noticeDismissed ? <LabsNotice key="labs-notice" /> : null}
        <BetaSection
          key="groups"
          page={page}
          icon="square.grid.2x2"
          title={m(msg("Thread groups"))}
          capability="threadGroups"
          setting="threadGroupsEnabled"
          footer={m(msg("Group related threads together by long-pressing any thread."))}
        />
        <GuestLinksSection key="guest-links" page={page} />
        <BetaSection
          key="workflows"
          page={page}
          icon="flowchart"
          title={m(msg("Workflows"))}
          setting="workflowsEnabled"
          footer={m(msg("Runs multi-step workflows from server files. While off, runs wait."))}
        />
        <BetaSection
          key="old-tool-calls"
          page={page}
          icon="trash"
          title={m(msg("Delete old tool calls"))}
          capability="deleteOldToolCalls"
          setting="deleteOldToolCalls"
          footer={m(msg("Permanently delete outdated tool calls from old threads."))}
          confirmOn={(environments, turnOn) =>
            void confirm({
              ...deleteOldToolCallsConfirmation(environments, m),
              destructive: true,
            }).then((confirmed) => {
              if (confirmed) turnOn();
            })
          }
        />
        <BetaSection
          key="external-browsers"
          page={page}
          icon="globe"
          title={m(msg("Your own browsers"))}
          setting="externalBrowsersEnabled"
          footer={m(
            msg(
              "Agents can use Chrome, Firefox or Safari with your sign-ins, through the T3 Code extension.",
            ),
          )}
        />
        <BetaSection
          key="compaction"
          page={page}
          icon="arrow.down.right.and.arrow.up.left"
          title={m(msg("Background compaction"))}
          setting="backgroundCompactionEnabled"
          footer={m(backgroundCompactionDescription)}
        />
        {page.targets.length > 0 || page.scopeConfigPending ? null : (
          <Note key="empty">
            {page.availableTargets.length === 0
              ? m(msg("Connect an environment to try its betas."))
              : page.projectSelected
                ? m(msg("Select a project with a checkout on a connected environment."))
                : m(msg("Use the filter above to select a connected environment."))}
          </Note>
        )}
        <ReallyEarlySection key="really-early" />
      </SettingsPage>
    </View>
  );
}

type SettingSwitchProps = ComponentProps<typeof SettingSwitch>;

/** A beta's switch, on the environments in the filter that offer it. */
function BetaSection(props: {
  readonly page: ScopedSettings;
  readonly icon: string;
  readonly title: string;
  readonly footer: string;
  readonly capability?: "deleteOldToolCalls" | "threadGroups";
  readonly setting:
    | "backgroundCompactionEnabled"
    | "deleteOldToolCalls"
    | "externalBrowsersEnabled"
    | "guestSharingEnabled"
    | "threadGroupsEnabled"
    | "workflowsEnabled";
  readonly denied?: NonNullable<SettingSwitchProps["denied"]>;
  readonly confirmOn?: NonNullable<SettingSwitchProps["confirmOn"]>;
}) {
  const { capability, footer, page, ...row } = props;
  const targets =
    capability === undefined
      ? page.targets
      : page.targets.filter(
          ({ environment }) =>
            environment.serverConfig.environment.capabilities[capability] === true,
        );
  if (targets.length === 0) return null;
  return (
    <GroupedSection footer={footer}>
      <SettingSwitch {...row} page={page} targets={targets} />
    </GroupedSection>
  );
}

function GuestLinksSection({ page }: { readonly page: ScopedSettings }) {
  const m = useMessages();
  const account = useAtomValue(cloudAccountAtom);
  const accountLoaded = useAtomValue(cloudAccountLoadedAtom);
  const signedOut = accountLoaded && account === null;
  const inUse = page.targets.some(({ settings }) => settings.guestSharingEnabled);
  // Turning guest links off works without T3 Connect.
  if (signedOut && !inUse) {
    return page.targets.length === 0 ? null : (
      <GroupedSection
        footer={m(msg("Let guests watch and suggest messages. Sign in to T3 Connect to enable."))}
      >
        <ValueRow
          icon="person.2"
          label={m(msg("Guest links"))}
          value={m(msg("Sign in"))}
          chevron="right"
          onPress={() => openAccount()}
        />
      </GroupedSection>
    );
  }
  return (
    <BetaSection
      page={page}
      icon="person.2"
      title={m(msg("Guest links"))}
      setting="guestSharingEnabled"
      footer={m(
        msg("Let guests watch and suggest messages. Turning it off stops every guest link."),
      )}
      // Guests arrive through T3 Connect, so a policy that turns Connect off turns this off too.
      denied={({ environment }) =>
        managedCapabilityDenial(environment.serverConfig.managedPolicy, "connect", m) ??
        (signedOut ? m(msg("Sign in to T3 Connect")) : undefined)
      }
    />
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

import { useAuth } from "@clerk/expo";
import { useAtomValue } from "@effect/atom-react";
import {
  backgroundCompactionDescription,
  deleteOldToolCallsConfirmation,
  managedCapabilityDenial,
} from "@t3tools/client-runtime/contract-labels";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { useGT, useMessages } from "gt-react-native";
import type { ComponentProps } from "react";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { Notice } from "../../components/ui/Notice";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
import { useAtomCommand } from "../../state/use-atom-command";
import { hasCloudPublicConfig } from "../cloud/publicConfig";
import { openAccount } from "../layout/account-presentation";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { SettingsRow } from "./components/SettingsRow";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { SettingSwitch } from "./components/SettingSwitch";
import { type ScopedSettings, useScopedSettingsTargets } from "./useScopedSettingsTargets";

/** One switch per beta for the environments in the filter. */
export function SettingsLabsRouteScreen() {
  const m = useMessages();
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const environmentMenu = useSettingsEnvironmentMenu();
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const preferences = useAtomValue(mobilePreferencesAtom);
  const page = useScopedSettingsTargets();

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
        <BetaSection
          page={page}
          icon="square.grid.2x2"
          label={gt`Thread groups`}
          capability="threadGroups"
          setting="threadGroupsEnabled"
          footer={gt`Group related threads together by long-pressing any thread.`}
        />
        {/* Clerk is only mounted when this build has T3 Connect. */}
        {hasCloudPublicConfig() ? (
          <GuestLinksWithSignIn page={page} />
        ) : (
          <GuestLinksSection page={page} />
        )}
        <BetaSection
          page={page}
          icon="flowchart"
          label={gt`Workflows`}
          setting="workflowsEnabled"
          footer={gt`Runs multi-step workflows from server files. While off, runs wait.`}
        />
        <BetaSection
          page={page}
          icon="trash"
          label={gt`Delete old tool calls`}
          capability="deleteOldToolCalls"
          setting="deleteOldToolCalls"
          footer={gt`Permanently delete outdated tool calls from old threads.`}
          confirmOn={(environments, turnOn) =>
            void Dialog.confirm({
              ...deleteOldToolCallsConfirmation(environments, m),
              destructive: true,
              onConfirm: turnOn,
            })
          }
        />
        <BetaSection
          page={page}
          icon="globe"
          label={gt`Your own browsers`}
          setting="externalBrowsersEnabled"
          footer={gt`Agents can use Chrome, Firefox or Safari with your sign-ins, through the T3 Code extension.`}
        />
        <BetaSection
          page={page}
          icon="arrow.down.right.and.arrow.up.left"
          label={gt`Background compaction`}
          setting="backgroundCompactionEnabled"
          footer={m(backgroundCompactionDescription)}
        />
        {page.targets.length > 0 || page.scopeConfigPending ? null : (
          <Text className="px-2 text-sm text-foreground-muted">
            {page.availableTargets.length === 0
              ? gt`Connect an environment to try its betas.`
              : page.projectSelected
                ? gt`Select a project with a checkout on a connected environment.`
                : gt`Use the filter above to select a connected environment.`}
          </Text>
        )}
        <SettingsSection
          title={gt`REALLY EARLY BE WARNED`}
          footer={gt`Collapse short subagent and PR updates once a newer reply arrives.`}
        >
          <SettingsSwitchRow
            icon="text.bubble"
            label={gt`Fold background updates`}
            value={preferences.value.foldBackgroundUpdates === true}
            onValueChange={(value) => void savePreferences({ foldBackgroundUpdates: value })}
          />
        </SettingsSection>
      </ScrollView>
    </SettingsScreen>
  );
}

type SettingSwitchProps = ComponentProps<typeof SettingSwitch>;

/** A beta's switch, on the environments in the filter that offer it. */
function BetaSection(
  props: Pick<SettingSwitchProps, "confirmOn" | "denied" | "icon" | "label"> & {
    readonly page: ScopedSettings;
    readonly footer: string;
    readonly capability?: "deleteOldToolCalls" | "threadGroups";
    readonly setting:
      | "backgroundCompactionEnabled"
      | "deleteOldToolCalls"
      | "externalBrowsersEnabled"
      | "guestSharingEnabled"
      | "threadGroupsEnabled"
      | "workflowsEnabled";
  },
) {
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
    <SettingsSection footer={footer}>
      <SettingSwitch {...row} page={page} targets={targets} />
    </SettingsSection>
  );
}

function GuestLinksWithSignIn({ page }: { readonly page: ScopedSettings }) {
  const gt = useGT();
  const { isLoaded, isSignedIn } = useAuth({ treatPendingAsSignedOut: false });
  const inUse = page.targets.some(({ settings }) => settings.guestSharingEnabled);
  // Turning guest links off works without T3 Connect.
  const signedOut = isLoaded && !isSignedIn;
  if (!signedOut || inUse) return <GuestLinksSection page={page} signedOut={signedOut} />;
  if (page.targets.length === 0) return null;
  return (
    <SettingsSection
      footer={gt`Let guests watch and suggest messages. Sign in to T3 Connect to enable.`}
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

function GuestLinksSection({
  page,
  signedOut = false,
}: {
  readonly page: ScopedSettings;
  readonly signedOut?: boolean;
}) {
  const gt = useGT();
  const m = useMessages();
  return (
    <BetaSection
      page={page}
      icon="person.2"
      label={gt`Guest links`}
      setting="guestSharingEnabled"
      footer={gt`Let guests watch and suggest messages. Turning it off stops every guest link.`}
      // Guests arrive through T3 Connect, so a policy that turns Connect off turns this off too.
      denied={({ environment }) =>
        managedCapabilityDenial(environment.serverConfig.managedPolicy, "connect", m) ??
        (signedOut ? gt`Sign in to T3 Connect` : undefined)
      }
    />
  );
}

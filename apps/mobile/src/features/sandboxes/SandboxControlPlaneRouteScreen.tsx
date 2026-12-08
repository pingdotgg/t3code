import { useAuth } from "@clerk/expo";
import { useAtomValue } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { normalizeSandboxControlPlaneUrl } from "@t3tools/client-runtime/state/sandbox";
import type { EnvironmentId, SandboxProfileSetting } from "@t3tools/contracts";
import { T, useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { ListRow } from "../../components/ui/ListRow";
import { Menu } from "../../components/ui/Menu";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { saveMobilePreferences } from "../../state/preferences";
import { useEnvironmentQuery } from "../../state/query";
import { invalidateSandboxStatus, sandboxEnvironment } from "../../state/sandbox";
import { useAtomCommand } from "../../state/use-atom-command";
import { hasCloudPublicConfig } from "../cloud/publicConfig";
import { SettingsRow } from "../settings/components/SettingsRow";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import { SettingsSection } from "../settings/components/SettingsSection";
import { TextFieldRow } from "./SandboxFormRows";
import { useSandboxHost, useSandboxPreferences } from "./useSandboxHost";

export function SandboxControlPlaneRouteScreen() {
  const gt = useGT();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const { host } = useSandboxHost();
  const hostId = host?.environmentId ?? null;
  const { controlPlaneUrl } = useSandboxPreferences();
  const saved = normalizeSandboxControlPlaneUrl(controlPlaneUrl);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  // Null until edited, so an address that loads or changes elsewhere still shows.
  const [draft, setDraft] = useState<string | null>(null);
  const status = useEnvironmentQuery(
    hostId === null || saved === null
      ? null
      : sandboxEnvironment.status({ environmentId: hostId, input: {} }),
  );

  const commit = async () => {
    if (draft === null) return;
    const next = normalizeSandboxControlPlaneUrl(draft);
    setDraft(null);
    if (next === saved) return;
    await savePreferences({ sandboxControlPlaneUrl: next ?? "" });
    if (hostId !== null) invalidateSandboxStatus(hostId, true);
  };

  return (
    <SettingsScreen title={gt`Control plane`}>
      <ScrollView
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-5 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <SettingsSection
          footer={gt`The address of an sbxctl control plane. When set, sandboxes are listed, made and woken through it with your ${{ account: "S3 Account" }}, and each one you make appears in your ${{ connect: "S3 Connect" }} environments. Leave blank to use sbxctl on a connected machine.`}
        >
          <TextFieldRow
            label={gt`Address`}
            value={draft ?? saved ?? ""}
            onChange={setDraft}
            onEndEditing={() => void commit()}
            placeholder="https://"
            keyboardType="url"
          />
        </SettingsSection>

        {saved !== null && hasCloudPublicConfig() ? <AccountSection /> : null}

        {saved !== null ? (
          <SettingsSection
            title={gt`Profiles`}
            footer={gt`Open a profile to see and change your own settings for it. They are kept by the control plane, so they follow you to every device.`}
          >
            {status.error ? (
              <Text className="p-4 text-base text-danger-foreground">{status.error}</Text>
            ) : hostId === null ? (
              <Text className="p-4 text-base text-foreground-muted">
                <T>Connect an environment to reach the control plane.</T>
              </Text>
            ) : !status.data ? (
              <Text className="p-4 text-base text-foreground-muted">
                <T>Loading profiles…</T>
              </Text>
            ) : status.data.profiles.length === 0 ? (
              <Text className="p-4 text-base text-foreground-muted">
                {status.data.error ?? gt`This control plane has no profiles for you.`}
              </Text>
            ) : (
              status.data.profiles.map((profile) => (
                <ListRow
                  key={profile.name}
                  label={profile.name}
                  description={profile.provider}
                  detail={
                    profile.isDefault || profile.name === status.data?.defaultProfile
                      ? gt`Default`
                      : undefined
                  }
                  onPress={() =>
                    navigation.navigate("SettingsSandboxProfile", { profile: profile.name })
                  }
                />
              ))
            )}
          </SettingsSection>
        ) : null}
      </ScrollView>
    </SettingsScreen>
  );
}

/** Rendered only with cloud config: without it there is no Clerk provider for `useAuth`. */
function AccountSection() {
  const gt = useGT();
  const navigation = useNavigation();
  const { isLoaded, isSignedIn } = useAuth({ treatPendingAsSignedOut: false });
  if (!isLoaded || isSignedIn) return null;
  return (
    <SettingsSection footer={gt`The control plane takes your account as its sign-in.`}>
      <SettingsRow
        icon="person.crop.circle"
        label={gt`S3 Account`}
        value={gt`Sign in`}
        onPress={() => navigation.navigate("SettingsAuth")}
      />
    </SettingsSection>
  );
}

export function SandboxProfileRouteScreen({
  route,
}: StaticScreenProps<{ readonly profile: string }>) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const { host } = useSandboxHost();
  const hostId = host?.environmentId ?? null;
  const profile = route.params.profile;
  const settings = useEnvironmentQuery(
    hostId === null
      ? null
      : sandboxEnvironment.profileSettings({ environmentId: hostId, input: { profile } }),
  );
  const changeable = settings.data?.settings.filter((setting) => setting.changeable) ?? [];

  return (
    <SettingsScreen title={profile}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-5 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <SettingsSection
          title={gt`Your settings`}
          footer={gt`Settings you may change for yourself on this profile. The rest are set by your team.`}
        >
          {settings.error ? (
            <Text className="p-4 text-base text-danger-foreground">{settings.error}</Text>
          ) : hostId === null ? (
            <Text className="p-4 text-base text-foreground-muted">
              <T>Connect an environment to reach the control plane.</T>
            </Text>
          ) : !settings.data ? (
            <Text className="p-4 text-base text-foreground-muted">
              <T>Loading settings…</T>
            </Text>
          ) : changeable.length === 0 ? (
            <Text className="p-4 text-base text-foreground-muted">
              <T>This profile has no settings you can change.</T>
            </Text>
          ) : (
            changeable.map((setting, index) => (
              <ProfileSettingRow
                key={setting.setting}
                first={index === 0}
                hostId={hostId}
                profile={profile}
                setting={setting}
                onChanged={settings.refresh}
              />
            ))
          )}
        </SettingsSection>
      </ScrollView>
    </SettingsScreen>
  );
}

function settingValueText(value: unknown): string {
  if (value === null || value === undefined) return "";
  return typeof value === "string" ? value : JSON.stringify(value);
}

function ProfileSettingRow(props: {
  readonly first: boolean;
  readonly hostId: EnvironmentId;
  readonly profile: string;
  readonly setting: SandboxProfileSetting;
  readonly onChanged: () => void;
}) {
  const gt = useGT();
  const { setting } = props;
  const setProfileSetting = useAtomCommand(sandboxEnvironment.setProfileSetting, {
    label: "sandbox profile setting",
    reportFailure: false,
  });
  const canOperate = useAtomValue(
    sandboxEnvironment.setProfileSetting.permissionAtom(props.hostId),
  );
  const value = settingValueText(setting.value);
  const yours = setting.from === "yours";

  const save = async (next: string | null) => {
    const result = await setProfileSetting({
      environmentId: props.hostId,
      input: { profile: props.profile, setting: setting.setting, value: next },
    });
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        Dialog.alert(gt`Could not change the setting`, String(squashAtomCommandFailure(result)));
      }
      return;
    }
    if (!result.value.ok) Dialog.alert(gt`Could not change the setting`, result.value.message);
    props.onChanged();
  };

  return (
    <View
      className={
        props.first
          ? "flex-row items-center gap-1 py-3 pl-4 pr-1"
          : "flex-row items-center gap-1 border-t border-border-subtle py-3 pl-4 pr-1"
      }
    >
      <View className="min-w-0 flex-1 gap-1">
        <Text textRole="body" className="text-foreground">
          {setting.setting}
        </Text>
        <Text className="text-sm text-foreground-muted" numberOfLines={2}>
          {value.length > 0 ? value : gt`Not set`}
          {" · "}
          {yours ? gt`yours` : setting.from}
        </Text>
        {setting.about ? (
          <Text className="text-sm text-foreground-muted">{setting.about}</Text>
        ) : null}
      </View>
      <Menu
        actions={[
          { id: "edit", title: gt`Edit`, attributes: { disabled: !canOperate } },
          {
            id: "reset",
            title: gt`Reset to the team's value`,
            attributes: { disabled: !canOperate || !yours },
          },
        ]}
        onPressAction={({ nativeEvent }) => {
          if (nativeEvent.event === "reset") {
            void save(null);
            return;
          }
          Dialog.prompt({
            title: setting.setting,
            ...(setting.about ? { message: setting.about } : {}),
            initialValue: value,
            confirmText: gt`Save`,
            onConfirm: (next) => void save(next.trim()),
          });
        }}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`Actions for ${{ setting: setting.setting }}`}
          className="h-11 w-11 items-center justify-center"
        >
          <SymbolView
            name="ellipsis"
            size={18}
            tintColorClassName="accent-icon"
            type="monochrome"
          />
        </Pressable>
      </Menu>
    </View>
  );
}

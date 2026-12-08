import { useAtomValue } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { normalizeSandboxControlPlaneUrl } from "@t3tools/client-runtime/state/sandbox";
import type { EnvironmentId, SandboxProfileSetting } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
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
import {
  controlPlaneAccountAtom,
  invalidateSandboxStatus,
  sandboxHostCommands,
  signInToControlPlane,
  signOutOfControlPlane,
} from "../../state/sandbox";
import { CONTROL_PLANE_SANDBOX_HOST } from "../../state/sandbox-host";
import { useAtomCommand } from "../../state/use-atom-command";
import { SettingsRow } from "../settings/components/SettingsRow";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import { SettingsSection } from "../settings/components/SettingsSection";
import { TextFieldRow } from "./SandboxFormRows";
import { useSandboxHost, useSandboxPreferences } from "./useSandboxHost";
import { useSandboxProfileSettings, useSandboxStatus } from "./useSandboxStatus";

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
  const status = useSandboxStatus(saved === null ? null : hostId);

  const commit = async () => {
    if (draft === null) return;
    const next = normalizeSandboxControlPlaneUrl(draft);
    setDraft(null);
    if (next === saved) return;
    await savePreferences({ sandboxControlPlaneUrl: next ?? "" });
    if (hostId !== null) invalidateSandboxStatus(hostId, true);
    // Set, this device asks the control plane itself; read it anew at its new address.
    invalidateSandboxStatus(CONTROL_PLANE_SANDBOX_HOST);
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
          footer={gt`The address of an sbxctl control plane. When set and signed in, this device asks it directly to list, make and wake sandboxes, so no computer needs to be online; each one you make appears in your ${{ connect: "S3 Connect" }} environments. Leave blank to use sbxctl on a connected machine.`}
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

        {saved !== null ? <ControlPlaneAccountSection /> : null}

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

/** This device's sign-in to the control plane, at the issuer it names. */
function ControlPlaneAccountSection() {
  const gt = useGT();
  const account = useAtomValue(controlPlaneAccountAtom);
  const [code, setCode] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const signIn = async () => {
    setFailure(null);
    await signInToControlPlane({ onCode: (userCode) => setCode(userCode) }).catch(
      (cause: unknown) => setFailure(cause instanceof Error ? cause.message : String(cause)),
    );
    setCode(null);
  };
  const state = AsyncResult.isSuccess(account) ? account.value : null;
  const signedIn = state?.signedIn === true;
  return (
    <SettingsSection
      title={gt`Account`}
      footer={
        failure ??
        (code === null
          ? gt`Sign in at the control plane's sign-in page. Your sandboxes there are yours on every device.`
          : gt`Approve the sign-in in your browser. It should show the code ${{ code }}.`)
      }
    >
      {signedIn ? (
        <SettingsRow
          icon="person.crop.circle"
          label={state.email ?? state.person ?? gt`Signed in`}
          value={gt`Sign out`}
          onPress={() => void signOutOfControlPlane()}
        />
      ) : (
        <SettingsRow
          icon="person.crop.circle"
          label={gt`Sign in`}
          disabled={code !== null || AsyncResult.isInitial(account)}
          {...(code === null ? {} : { value: gt`Waiting…` })}
          onPress={() => void signIn()}
        />
      )}
    </SettingsSection>
  );
}

/** Where a change is kept: the control plane says, or (older ones) it is the person's. */
function settingScope(setting: SandboxProfileSetting): "yours" | "team" | null {
  if (setting.scope !== undefined) return setting.scope;
  return setting.changeable ? "yours" : null;
}

/** A value the team set on the control plane, not the profile's config file. */
function isTeamKept(setting: SandboxProfileSetting): boolean {
  return setting.from.startsWith("team (");
}

export function SandboxProfileRouteScreen({
  route,
}: StaticScreenProps<{ readonly profile: string }>) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const { host } = useSandboxHost();
  const hostId = host?.environmentId ?? null;
  const profile = route.params.profile;
  const settings = useSandboxProfileSettings(hostId, profile);
  const all = settings.data?.settings ?? [];
  const yours = all.filter((setting) => settingScope(setting) === "yours");
  // The team's changed on the control plane first, then the rest.
  const team = all
    .filter((setting) => settingScope(setting) === "team")
    .sort((a, b) => Number(isTeamKept(b)) - Number(isTeamKept(a)));
  const history = settings.data?.history ?? [];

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
          footer={gt`Kept by the control plane for you alone, on every device you use.`}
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
          ) : yours.length === 0 ? (
            <Text className="p-4 text-base text-foreground-muted">
              <T>This profile has no settings you can change.</T>
            </Text>
          ) : (
            yours.map((setting, index) => (
              <ProfileSettingRow
                key={setting.setting}
                first={index === 0}
                hostId={hostId}
                profile={profile}
                setting={setting}
                scope="yours"
                onChanged={settings.refresh}
              />
            ))
          )}
        </SettingsSection>
        {hostId !== null && team.length > 0 ? (
          <SettingsSection
            title={gt`Team (you are an admin)`}
            footer={gt`A change here applies to everyone who uses this profile, from their next sandbox on. Reset puts back what the profile's config file says.`}
          >
            {team.map((setting, index) => (
              <ProfileSettingRow
                key={setting.setting}
                first={index === 0}
                hostId={hostId}
                profile={profile}
                setting={setting}
                scope="team"
                onChanged={settings.refresh}
              />
            ))}
          </SettingsSection>
        ) : null}
        {history.length > 0 ? (
          <SettingsSection title={gt`Recent team changes`}>
            {history.slice(0, 10).map((change, index) => (
              <View
                key={`${change.at}-${change.setting}`}
                className={
                  index === 0 ? "gap-1 px-4 py-3" : "gap-1 border-t border-border-subtle px-4 py-3"
                }
              >
                <Text textRole="body" className="text-foreground">
                  {change.setting}
                </Text>
                <Text className="text-sm text-foreground-muted" numberOfLines={2}>
                  {`${changeValueText(change.before)} → ${changeValueText(change.after)} · ${change.person} · ${change.at.slice(0, 16).replace("T", " ")}`}
                </Text>
              </View>
            ))}
          </SettingsSection>
        ) : null}
      </ScrollView>
    </SettingsScreen>
  );
}

function settingValueText(value: unknown): string {
  if (value === null || value === undefined) return "";
  return typeof value === "string" ? value : JSON.stringify(value);
}

function changeValueText(value: unknown): string {
  return value === null || value === undefined ? "(unset)" : settingValueText(value);
}

function ProfileSettingRow(props: {
  readonly first: boolean;
  readonly hostId: EnvironmentId;
  readonly profile: string;
  readonly setting: SandboxProfileSetting;
  readonly scope: "yours" | "team";
  readonly onChanged: () => void;
}) {
  const gt = useGT();
  const { setting } = props;
  const setProfileSetting = useAtomCommand(sandboxHostCommands.setProfileSetting, {
    label: "sandbox profile setting",
    reportFailure: false,
  });
  const canOperate = useAtomValue(
    sandboxHostCommands.setProfileSetting.permissionAtom(props.hostId),
  );
  const value = settingValueText(setting.value);
  // What can be taken back out: a value of the person's own, or one the team set here.
  const resettable = props.scope === "yours" ? setting.from === "yours" : isTeamKept(setting);
  const source =
    props.scope === "yours"
      ? setting.from === "yours"
        ? gt`yours`
        : setting.from
      : isTeamKept(setting)
        ? gt`changed`
        : gt`file`;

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
          {source}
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
            title:
              props.scope === "team"
                ? gt`Reset to the config file's value`
                : gt`Reset to the team's value`,
            attributes: { disabled: !canOperate || !resettable },
          },
        ]}
        onPressAction={({ nativeEvent }) => {
          if (nativeEvent.event === "reset") {
            void save(null);
            return;
          }
          Dialog.prompt({
            title: setting.setting,
            ...(props.scope === "team"
              ? { message: gt`This changes it for everyone who uses this profile.` }
              : setting.about
                ? { message: setting.about }
                : {}),
            initialValue: value,
            confirmText: props.scope === "team" ? gt`Save for everyone` : gt`Save`,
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

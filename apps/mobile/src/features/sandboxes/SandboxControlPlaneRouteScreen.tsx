import { useAtomValue } from "@effect/atom-react";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { normalizeSandboxControlPlaneUrl } from "@t3tools/client-runtime/state/sandbox";
import {
  collectSandboxProviders,
  resolveEffectiveDefaultProfile,
} from "@t3tools/client-runtime/state/sandbox-logic";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  SandboxProfileInfo,
  SandboxProfileProvider,
  SandboxProfileSetting,
} from "@t3tools/contracts/sandbox";
import {
  validateProfileName,
  validateSandboxProviderName,
} from "@t3tools/shared/sandbox/controlPlane";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import { DEFAULT_SANDBOX_CONNECTION_RETENTION_DAYS } from "@t3tools/contracts/settings";
import { part, plural, T, useGT } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { ListRow } from "../../components/ui/ListRow";
import { Menu } from "../../components/ui/Menu";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { mobilePreferencesAtom, saveMobilePreferences } from "../../state/preferences";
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
import { SettingsSwitchRow } from "../settings/components/SettingsSwitchRow";
import { MenuSelectRow, TextFieldRow } from "./SandboxFormRows";
import { useSandboxHost, useSandboxPreferences } from "./useSandboxHost";
import { useSandboxProfileSettings, useSandboxStatus, useSandboxTeam } from "./useSandboxStatus";

export function SandboxControlPlaneRouteScreen() {
  const gt = useGT();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const { host } = useSandboxHost();
  const hostId = host?.environmentId ?? null;
  const { controlPlaneUrl, defaultProfileOverride } = useSandboxPreferences();
  const saved = normalizeSandboxControlPlaneUrl(controlPlaneUrl);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  // Null until edited, so an address that loads or changes elsewhere still shows.
  const [draft, setDraft] = useState<string | null>(null);
  const status = useSandboxStatus(saved === null ? null : hostId);
  const effectiveDefaultProfile = status.data
    ? resolveEffectiveDefaultProfile(
        status.data.profiles,
        status.data.defaultProfile,
        defaultProfileOverride,
      )
    : null;

  const commit = async () => {
    if (draft === null) return;
    const next = normalizeSandboxControlPlaneUrl(draft);
    setDraft(null);
    if (next === saved) return;
    await savePreferences({ sandboxControlPlaneUrl: next ?? "", sandboxDefaultProfile: "" });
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
          footer={gt`The address of an sbxctl control plane. When set and signed in, this device asks it directly to list, make and wake sandboxes, so no computer needs to be online; each one you make appears in your ${{ connect: "S3 Connect" }} environments.`}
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

        <SandboxConnectionRetentionSection />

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
            ) : (
              <>
                {status.data.profiles.length === 0 ? (
                  <Text className="p-4 text-base text-foreground-muted">
                    {status.data.error ?? gt`This control plane has no profiles yet.`}
                  </Text>
                ) : (
                  status.data.profiles.map((profile) => (
                    <ListRow
                      key={profile.name}
                      label={profile.name}
                      {...(profile.provider ? { description: profile.provider } : {})}
                      detail={profile.name === effectiveDefaultProfile ? gt`Default` : undefined}
                      onPress={() =>
                        navigation.navigate("SettingsSandboxProfile", { profile: profile.name })
                      }
                    />
                  ))
                )}
                <NewControlPlaneProfileRow
                  hostId={hostId}
                  profiles={status.data.profiles}
                  providers={collectSandboxProviders(status.data)}
                  onCreated={status.refresh}
                />
              </>
            )}
          </SettingsSection>
        ) : null}

        {saved !== null && hostId !== null ? <ControlPlaneTeamSection hostId={hostId} /> : null}
      </ScrollView>
    </SettingsScreen>
  );
}

const RETENTION_DAY_CHOICES: ReadonlyArray<number> = [1, 3, 7, 14, 30];

function retentionLabel(gt: ReturnType<typeof useGT>, count: number) {
  return gt`${plural(
    { count },
    {
      one: part`Older than ${{ count }} day`,
      other: part`Older than ${{ count }} days`,
    },
  )}`;
}

/** How old a sandbox connection saved on this device may get before it is removed. */
function SandboxConnectionRetentionSection() {
  const gt = useGT();
  const preferences = useAtomValue(mobilePreferencesAtom);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const saved = AsyncResult.isSuccess(preferences)
    ? preferences.value.sandboxConnectionRetentionDays
    : undefined;
  const retentionDays = saved === undefined ? DEFAULT_SANDBOX_CONNECTION_RETENTION_DAYS : saved;
  const choices =
    retentionDays === null || RETENTION_DAY_CHOICES.includes(retentionDays)
      ? RETENTION_DAY_CHOICES
      : [...RETENTION_DAY_CHOICES, retentionDays].sort((a, b) => a - b);
  return (
    <SettingsSection
      footer={gt`Removes sandbox connections saved on this device that have not been used for this long. Pinned and connected ones stay.`}
    >
      <MenuSelectRow
        label={gt`Remove old connections`}
        value={retentionDays === null ? gt`Never` : retentionLabel(gt, retentionDays)}
        actions={[
          ...choices.map((days) => ({
            id: String(days),
            title: retentionLabel(gt, days),
            state: retentionDays === days ? ("on" as const) : ("off" as const),
          })),
          { id: "never", title: gt`Never`, state: retentionDays === null ? "on" : "off" },
        ]}
        onSelect={(id) =>
          void savePreferences({
            sandboxConnectionRetentionDays: id === "never" ? null : Number(id),
          })
        }
      />
    </SettingsSection>
  );
}

function NewControlPlaneProfileRow(props: {
  readonly hostId: EnvironmentId;
  readonly profiles: ReadonlyArray<SandboxProfileInfo>;
  readonly providers: ReadonlyArray<SandboxProfileProvider>;
  readonly onCreated: () => void;
}) {
  const gt = useGT();
  const createProfile = useAtomCommand(sandboxHostCommands.createProfile, {
    label: "sandbox create profile",
    reportFailure: false,
  });
  const canOperate = useAtomValue(sandboxHostCommands.createProfile.permissionAtom(props.hostId));
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [repo, setRepo] = useState("");
  const [provider, setProvider] = useState<string | null>(null);
  const [customProvider, setCustomProvider] = useState("");
  const [like, setLike] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const validName = validateProfileName(name);
  const usingCustomProvider = props.providers.length === 0 || provider === "__custom__";
  const rawProvider = usingCustomProvider ? customProvider : (provider ?? "");
  const trimmedProvider = rawProvider.trim();
  const validatedProvider = trimmedProvider ? validateSandboxProviderName(trimmedProvider) : null;
  const providerError = trimmedProvider.length > 0 && validatedProvider === null;

  const submit = async () => {
    if (!validName || providerError || busy) return;
    setBusy(true);
    const result = await createProfile({
      environmentId: props.hostId,
      input: {
        name: validName,
        ...(validatedProvider ? { provider: validatedProvider } : {}),
        ...(repo.trim() ? { repo: repo.trim() } : {}),
        ...(like ? { like } : {}),
      },
    });
    setBusy(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        Dialog.alert(gt`Could not create profile`, String(squashAtomCommandFailure(result)));
      }
      return;
    }
    if (!result.value.ok) {
      Dialog.alert(gt`Could not create profile`, result.value.message);
      return;
    }
    setName("");
    setRepo("");
    setProvider(null);
    setCustomProvider("");
    setLike(null);
    setOpen(false);
    props.onCreated();
  };

  if (!open) {
    return (
      <ListActionRow
        icon="plus"
        label={gt`New profile`}
        disabled={!canOperate}
        onPress={() => setOpen(true)}
      />
    );
  }

  return (
    <View className="border-t border-border-subtle">
      <TextFieldRow
        label={gt`Name`}
        value={name}
        onChange={setName}
        placeholder={gt`e.g. api`}
        error={
          name.trim().length > 0 && !validName
            ? gt`Lowercase letters, digits, and dashes, starting with a letter (max 20).`
            : null
        }
      />
      <TextFieldRow
        borderTop
        label={gt`Repository`}
        value={repo}
        onChange={setRepo}
        placeholder={gt`Optional, e.g. owner/repo`}
        keyboardType="url"
      />
      {props.providers.length > 0 ? (
        <MenuSelectRow
          borderTop
          label={gt`Provider`}
          value={provider === "__custom__" ? gt`Custom…` : (provider ?? gt`Default`)}
          actions={[
            { id: "__default__", title: gt`Default`, state: provider === null ? "on" : "off" },
            ...props.providers.map((candidate) => ({
              id: candidate.name,
              title: candidate.name,
              ...(candidate.description !== candidate.name
                ? { subtitle: candidate.description }
                : {}),
              state: provider === candidate.name ? ("on" as const) : ("off" as const),
            })),
            {
              id: "__custom__",
              title: gt`Custom…`,
              state: provider === "__custom__" ? "on" : "off",
            },
          ]}
          onSelect={(value) => setProvider(value === "__default__" ? null : value)}
        />
      ) : null}
      {usingCustomProvider ? (
        <TextFieldRow
          borderTop
          label={props.providers.length === 0 ? gt`Provider` : gt`Custom provider`}
          value={customProvider}
          onChange={setCustomProvider}
          placeholder={gt`Optional provider ID`}
          error={
            providerError
              ? gt`Lowercase letters, digits, dots, underscores, or dashes, starting with a letter (max 64).`
              : null
          }
        />
      ) : null}
      {props.profiles.length > 0 ? (
        <MenuSelectRow
          borderTop
          label={gt`Copy from`}
          value={like ?? gt`Defaults`}
          actions={[
            { id: "__none__", title: gt`Defaults`, state: like === null ? "on" : "off" },
            ...props.profiles.map((candidate) => ({
              id: candidate.name,
              title: candidate.name,
              state: like === candidate.name ? ("on" as const) : ("off" as const),
            })),
          ]}
          onSelect={(value) => setLike(value === "__none__" ? null : value)}
        />
      ) : null}
      <View className="flex-row gap-3 border-t border-border-subtle p-4">
        <Button
          label={gt`Create profile`}
          size="compact"
          tone="primary"
          disabled={!validName || providerError || !canOperate || busy}
          loading={busy}
          onPress={() => void submit()}
        />
        <Button label={gt`Cancel`} size="compact" disabled={busy} onPress={() => setOpen(false)} />
      </View>
    </View>
  );
}

/** Who may sign in to the control plane, with admin actions when the signed-in person is one. */
function ControlPlaneTeamSection({ hostId }: { readonly hostId: EnvironmentId }) {
  const gt = useGT();
  const team = useSandboxTeam(hostId);
  const addMember = useAtomCommand(sandboxHostCommands.addTeamMember, {
    label: "sandbox add team member",
    reportFailure: false,
  });
  const removeMember = useAtomCommand(sandboxHostCommands.removeTeamMember, {
    label: "sandbox remove team member",
    reportFailure: false,
  });
  const canOperate = useAtomValue(sandboxHostCommands.addTeamMember.permissionAtom(hostId));
  const [adding, setAdding] = useState(false);
  const [email, setEmail] = useState("");
  const [sandboxName, setSandboxName] = useState("");
  const [isAdmin, setIsAdmin] = useState(false);
  const [busy, setBusy] = useState(false);

  // Older control planes have no `team ls`: hide quietly unless data loaded.
  if (!team.data) return null;
  const data = team.data;

  const submitAdd = async () => {
    const trimmed = email.trim();
    if (!trimmed || busy) return;
    setBusy(true);
    const result = await addMember({
      environmentId: hostId,
      input: {
        email: trimmed,
        admin: isAdmin,
        ...(sandboxName.trim() ? { name: sandboxName.trim() } : {}),
      },
    });
    setBusy(false);
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        Dialog.alert(gt`Could not add team member`, String(squashAtomCommandFailure(result)));
      }
      return;
    }
    if (!result.value.ok) {
      Dialog.alert(gt`Could not add team member`, result.value.message);
      return;
    }
    setEmail("");
    setSandboxName("");
    setIsAdmin(false);
    setAdding(false);
    team.refresh();
  };

  const toggleAdmin = async (memberEmail: string, nextAdmin: boolean) => {
    const result = await addMember({
      environmentId: hostId,
      input: { email: memberEmail, admin: nextAdmin },
    });
    if (result._tag === "Failure") {
      if (!isAtomCommandInterrupted(result)) {
        Dialog.alert(gt`Could not update team member`, String(squashAtomCommandFailure(result)));
      }
      return;
    }
    if (!result.value.ok) Dialog.alert(gt`Could not update team member`, result.value.message);
    team.refresh();
  };

  const confirmRemove = (memberEmail: string) => {
    Dialog.alert(
      gt`Remove ${{ email: memberEmail }}?`,
      gt`They will no longer be able to sign in to this control plane. Their sandboxes stay.`,
      [
        { text: gt`Cancel`, style: "cancel" },
        {
          text: gt`Remove`,
          style: "destructive",
          onPress: () => {
            void (async () => {
              const result = await removeMember({
                environmentId: hostId,
                input: { email: memberEmail },
              });
              if (result._tag === "Failure") {
                if (!isAtomCommandInterrupted(result)) {
                  Dialog.alert(
                    gt`Could not remove team member`,
                    String(squashAtomCommandFailure(result)),
                  );
                }
                return;
              }
              if (!result.value.ok) {
                Dialog.alert(gt`Could not remove team member`, result.value.message);
              }
              team.refresh();
            })();
          },
        },
      ],
    );
  };

  return (
    <SettingsSection
      title={gt`Team`}
      footer={
        data.allowDomain
          ? gt`Who may sign in to this control plane (plus everyone at ${{ domain: data.allowDomain }}).`
          : gt`Who may sign in to this control plane.`
      }
    >
      {data.members.map((member, index) => {
        const editable = data.admin && member.from === "control plane";
        const isSelf = member.name !== null && member.name === data.you;
        const detail = [
          ...(member.name ? [member.name] : []),
          ...(member.admin ? [gt`admin`] : []),
          member.from === "config file" ? gt`config file` : gt`control plane`,
        ].join(" · ");
        return (
          <View
            key={member.email}
            className={
              index === 0
                ? "flex-row items-center gap-1 py-3 pl-4 pr-1"
                : "flex-row items-center gap-1 border-t border-border-subtle py-3 pl-4 pr-1"
            }
          >
            <View className="min-w-0 flex-1 gap-1">
              <Text textRole="body" className="text-foreground" numberOfLines={1}>
                {member.email}
              </Text>
              <Text className="text-sm text-foreground-muted" numberOfLines={1}>
                {detail}
              </Text>
            </View>
            {editable ? (
              <Menu
                actions={[
                  {
                    id: "toggle-admin",
                    title: member.admin ? gt`Remove admin` : gt`Make admin`,
                    attributes: { disabled: !canOperate || (member.admin && isSelf) },
                  },
                  {
                    id: "remove",
                    title: gt`Remove`,
                    attributes: { destructive: true, disabled: !canOperate || isSelf },
                  },
                ]}
                onPressAction={({ nativeEvent }) => {
                  if (nativeEvent.event === "toggle-admin") {
                    void toggleAdmin(member.email, !member.admin);
                  } else if (nativeEvent.event === "remove") {
                    confirmRemove(member.email);
                  }
                }}
              >
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={gt`Actions for ${{ email: member.email }}`}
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
            ) : null}
          </View>
        );
      })}
      {data.admin ? (
        adding ? (
          <View className="border-t border-border-subtle">
            <TextFieldRow
              label={gt`Email`}
              value={email}
              onChange={setEmail}
              placeholder="name@example.com"
              keyboardType="email-address"
            />
            <TextFieldRow
              borderTop
              label={gt`Sandbox username`}
              value={sandboxName}
              onChange={setSandboxName}
              placeholder={gt`Optional`}
            />
            <SettingsSwitchRow
              label={gt`Admin`}
              value={isAdmin}
              disabled={!canOperate || busy}
              onValueChange={setIsAdmin}
            />
            <View className="flex-row gap-3 border-t border-border-subtle p-4">
              <Button
                label={gt`Add member`}
                size="compact"
                tone="primary"
                disabled={!email.trim() || !canOperate || busy}
                loading={busy}
                onPress={() => void submitAdd()}
              />
              <Button
                label={gt`Cancel`}
                size="compact"
                disabled={busy}
                onPress={() => setAdding(false)}
              />
            </View>
          </View>
        ) : (
          <ListActionRow
            icon="person.badge.plus"
            label={gt`Add member`}
            disabled={!canOperate}
            onPress={() => setAdding(true)}
          />
        )
      ) : null}
    </SettingsSection>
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
  if (setting.scope === "yours" || setting.scope === "team") return setting.scope;
  if (!setting.changeable) return null;
  return setting.scope === null ? "team" : "yours";
}

/** A value kept on the control plane (team override or control-plane-created profile). */
function isTeamKept(setting: SandboxProfileSetting): boolean {
  return setting.from.startsWith("team (") || setting.from.startsWith("profile (");
}

export function SandboxProfileRouteScreen({
  route,
}: StaticScreenProps<{ readonly profile: string }>) {
  const gt = useGT();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const { host } = useSandboxHost();
  const hostId = host?.environmentId ?? null;
  const profile = route.params.profile;
  const { defaultProfileOverride } = useSandboxPreferences();
  const status = useSandboxStatus(hostId);
  const savePreferences = useAtomCommand(saveMobilePreferences);
  const settings = useSandboxProfileSettings(hostId, profile);
  const removeProfile = useAtomCommand(sandboxHostCommands.removeProfile, {
    label: "sandbox remove profile",
    reportFailure: false,
  });
  const canRemove = useAtomValue(sandboxHostCommands.removeProfile.permissionAtom(hostId));
  const effectiveDefaultProfile = status.data
    ? resolveEffectiveDefaultProfile(
        status.data.profiles,
        status.data.defaultProfile,
        defaultProfileOverride,
      )
    : null;
  const isEffectiveDefault = profile === effectiveDefaultProfile;
  const hasDefaultOverride = defaultProfileOverride === profile;
  const all = settings.data?.settings ?? [];
  const stored = settings.data?.stored === true;
  const isAdmin = settings.data?.admin === true;
  const yours = all.filter((setting) => settingScope(setting) === "yours");
  // Settings changed on the control plane first, then the rest.
  const team = all
    .filter((setting) => settingScope(setting) === "team")
    .sort((a, b) => Number(isTeamKept(b)) - Number(isTeamKept(a)));
  const history = settings.data?.history ?? [];

  const confirmRemoveProfile = () => {
    if (hostId === null) return;
    Dialog.alert(
      gt`Remove profile ${{ profile }}?`,
      gt`It will be removed from the control plane once it has no sandboxes left.`,
      [
        { text: gt`Cancel`, style: "cancel" },
        {
          text: gt`Remove`,
          style: "destructive",
          onPress: () => {
            void (async () => {
              const result = await removeProfile({
                environmentId: hostId,
                input: { name: profile },
              });
              if (result._tag === "Failure") {
                if (!isAtomCommandInterrupted(result)) {
                  Dialog.alert(
                    gt`Could not remove profile`,
                    String(squashAtomCommandFailure(result)),
                  );
                }
                return;
              }
              if (!result.value.ok) {
                Dialog.alert(gt`Could not remove profile`, result.value.message);
                return;
              }
              if (defaultProfileOverride === profile) {
                await savePreferences({ sandboxDefaultProfile: "" });
              }
              if (navigation.canGoBack()) navigation.goBack();
            })();
          },
        },
      ],
    );
  };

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
                stored={stored}
                onChanged={settings.refresh}
              />
            ))
          )}
        </SettingsSection>
        {hostId !== null && team.length > 0 ? (
          <SettingsSection
            title={
              stored
                ? isAdmin
                  ? gt`Profile (you are an admin)`
                  : gt`Profile`
                : gt`Team (you are an admin)`
            }
            footer={
              stored
                ? gt`A change here updates this profile for everyone, from their next sandbox on. Reset restores the control plane's defaults.`
                : gt`A change here applies to everyone who uses this profile, from their next sandbox on. Reset puts back what the profile's config file says.`
            }
          >
            {team.map((setting, index) => (
              <ProfileSettingRow
                key={setting.setting}
                first={index === 0}
                hostId={hostId}
                profile={profile}
                setting={setting}
                scope="team"
                stored={stored}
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
        {!isEffectiveDefault ? (
          <SettingsSection>
            <ListActionRow
              icon="star"
              label={gt`Set as default profile`}
              onPress={() => void savePreferences({ sandboxDefaultProfile: profile })}
            />
          </SettingsSection>
        ) : hasDefaultOverride ? (
          <SettingsSection>
            <ListActionRow
              icon="arrow.uturn.backward"
              label={gt`Use control plane default`}
              onPress={() => void savePreferences({ sandboxDefaultProfile: "" })}
            />
          </SettingsSection>
        ) : null}
        {hostId !== null && stored && team.length > 0 ? (
          <SettingsSection>
            <ListActionRow
              icon="trash"
              tone="danger"
              label={gt`Remove profile`}
              disabled={!canRemove}
              onPress={confirmRemoveProfile}
            />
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
  readonly stored: boolean;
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
  // What can be taken back out: a value of the person's own, or one kept on the control plane.
  const resettable = props.scope === "yours" ? setting.from === "yours" : isTeamKept(setting);
  const source =
    props.scope === "yours"
      ? setting.from === "yours"
        ? gt`yours`
        : setting.from
      : isTeamKept(setting)
        ? props.stored
          ? gt`profile`
          : gt`changed`
        : props.stored
          ? gt`default`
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
                ? props.stored
                  ? gt`Reset to defaults`
                  : gt`Reset to the config file's value`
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

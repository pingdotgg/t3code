import { useAtomValue } from "@effect/atom-react";
import {
  AuthProvidersManageScope,
  defaultInstanceIdForDriver,
  isManagedDriverAllowed,
  type EnvironmentId,
  type ServerProvider,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import { useFocusEffect, useNavigation } from "@react-navigation/native";
import { msg, T, useGT, useLocale, useMessages } from "gt-react-native";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { Linking, PermissionsAndroid, Platform, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text, AppTextInput } from "../../components/ui/AppText";
import { Button } from "../../components/ui/Button";
import * as Dialog from "../../components/ui/Dialog";
import { ListRow } from "../../components/ui/ListRow";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { m as mNow } from "../../i18n/forkMessages";
import type { MessageResolver } from "../../i18n/messages";
import { setPhoneServerSettings, usePhoneServerSettings } from "../../state/phone-server-settings";
import { useWorkspaceEnvironments } from "../../state/workspace";
import { confirmPhoneServerReplacement } from "../phone/confirmPhoneServerReplacement";
import {
  connectPhoneServer,
  forgetPhoneEnvironments,
  startAndReconnectPhoneServer,
  usePhoneServerRuntime,
  stopPhoneServerWhenSettled,
  updatePhoneServer,
} from "../phone/phone-server";
import { releasePhoneSharing } from "../phone/phone-sharing-commands";
import { PhoneSharingSection } from "../phone/PhoneSharingSection";
import { environmentCatalog } from "../../connection/catalog";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useRemoteConnections } from "../../state/use-remote-environment-registry";
import { useAtomCommand } from "../../state/use-atom-command";
import { runtimeConnectionErrorText } from "../connection/environmentStatusText";
import { planProviderEnabledToggle } from "../settings/antigravity-setup";
import { ProviderAccount } from "../settings/SettingsProviderAccountsRouteScreen";
import { refreshPhoneProviders } from "../phone/phone-provider";
import { SettingsScreen } from "../settings/components/SettingsScreen";
import { SettingsSection } from "../settings/components/SettingsSection";
import {
  DEVICE_SERVER_PORT,
  inspectDeviceRuntime,
  requireDeviceRuntime,
  useDeviceRuntimeStatus,
  type DeviceRuntimeInspection,
  type DeviceRuntimeJob,
  type LoginProvider,
  type DeviceRuntimeStatus,
} from "./device-runtime";

/** By the native job's step id; an id missing here shows the native English title. */
const JOB_STEP_TITLES: Partial<Record<string, string>> = {
  ubuntu: msg("Downloading Ubuntu"),
  packages: msg("Installing Ubuntu packages"),
  node: msg("Installing Node.js"),
  "claude-code": msg("Installing Claude Code"),
  codex: msg("Installing Codex"),
  muse: msg("Installing Muse Code"),
  t3: msg("Installing T3 Code"),
  "upgrade-claude-code": msg("Updating Claude Code"),
  cleanup: msg("Cleaning up"),
};

function jobStepTitle(job: DeviceRuntimeJob, resolve: MessageResolver): string {
  const title =
    job.kind === "update" && job.step === "t3"
      ? msg("Updating T3 Code")
      : JOB_STEP_TITLES[job.step ?? ""];
  return title === undefined ? (job.stepTitle ?? "") : resolve(title);
}

/** Progress shows in a notification while T3 Code is in the background; Android 13+ asks first. */
function requestNotifications(): Promise<unknown> {
  if (Platform.OS !== "android" || Platform.Version < 33) return Promise.resolve();
  return PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.POST_NOTIFICATIONS).catch(
    () => undefined,
  );
}

/**
 * Android 11+ grants phone storage as All files access in system settings; older versions
 * ask with a dialog. Ubuntu sees it at /sdcard either way, once the grant lands.
 */
function requestStorageAccess(): Promise<unknown> {
  if (Platform.OS !== "android") return Promise.resolve();
  if (Platform.Version >= 30) {
    requireDeviceRuntime().openStorageSettings();
    return Promise.resolve();
  }
  return PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.WRITE_EXTERNAL_STORAGE).catch(
    () => undefined,
  );
}

function errorText(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.length > 0 ? error.message : fallback;
}

/** Ubuntu and T3 are independent of the agents installed inside them. */
export function DeviceRuntimeSetupScreen() {
  const native = requireDeviceRuntime();
  const navigation = useNavigation();
  const gt = useGT();
  const m = useMessages();
  const locale = useLocale();
  const insets = useSafeAreaInsets();
  const { status, refresh } = useDeviceRuntimeStatus();
  const [inspection, setInspection] = useState<DeviceRuntimeInspection | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [showLog, setShowLog] = useState(false);
  const settings = usePhoneServerSettings();
  const { onSetEnvironmentEnabled } = useRemoteConnections();
  const runtime = usePhoneServerRuntime();
  const inspectionId = useRef(0);
  const environment =
    useWorkspaceEnvironments().find(
      (candidate) => candidate.environmentId === settings?.environmentId,
    ) ?? null;
  const connected = environment?.connectionState === "connected";

  const inspect = useCallback(() => {
    const id = ++inspectionId.current;
    if (!native.getStatus().installed) {
      setInspection(null);
      return;
    }
    inspectDeviceRuntime()
      .then((result) => {
        if (id === inspectionId.current) setInspection(result);
      })
      .catch((cause: unknown) => {
        if (id === inspectionId.current)
          setError(errorText(cause, mNow(msg("Couldn't check the installation."))));
      });
  }, [native]);

  useFocusEffect(
    useCallback(() => {
      refresh();
      inspect();
    }, [refresh, inspect]),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- re-reads Ubuntu once setup or sign-in finishes natively
  useEffect(() => {
    const job = native.addListener("onJob", (next) => {
      if (!next.running) inspect();
    });
    const login = native.addListener("onLogin", (next) => {
      if (next.state === "done") {
        inspect();
        if (connected && settings) {
          void refreshPhoneProviders(settings.environmentId).catch((cause: unknown) =>
            setError(errorText(cause, mNow(msg("Couldn't check the installation.")))),
          );
        }
      }
    });
    return () => {
      job.remove();
      login.remove();
    };
  }, [native, inspect, connected, settings]);
  const installing = status.job?.running === true;
  const previousVersion = inspection?.previousVersion;

  const signingIn =
    status.login?.state === "starting" ||
    status.login?.state === "browser" ||
    status.login?.state === "deviceCode";
  const disabled = busy !== null || installing || signingIn || runtime.starting;

  // A promise chain: React Compiler can't compile try/finally.
  const run = (label: string, action: () => Promise<unknown>) => {
    setBusy(label);
    setError(null);
    return action()
      .catch((cause: unknown) => setError(errorText(cause, gt`That didn't finish.`)))
      .then(() => {
        setBusy(null);
        refresh();
      });
  };
  const installRuntime = () => requestNotifications().then(() => native.install());
  const install = () => run("install", installRuntime);
  // The server's environment goes with Ubuntu: its id lives in the deleted files.
  const forgetDeviceServer = async () => {
    setPhoneServerSettings(null);
    await forgetPhoneEnvironments(DEVICE_SERVER_PORT);
  };
  const reinstall = () =>
    Dialog.alert(
      gt`Reinstall?`,
      gt`Deletes Ubuntu with everything in it, including the threads and agent accounts on this phone, then installs it again.`,
      [
        { text: gt`Cancel`, style: "cancel" },
        {
          text: gt`Reinstall`,
          style: "destructive",
          onPress: () =>
            void run("install", async () => {
              if (settings) setPhoneServerSettings({ ...settings, autoStart: false });
              const stillListed = await releasePhoneSharing();
              await stopPhoneServerWhenSettled();
              await native.remove();
              await forgetDeviceServer();
              setInspection(null);
              await installRuntime();
              if (stillListed) setError(stillListed);
            }),
        },
      ],
    );
  const remove = () =>
    Dialog.alert(
      gt`Remove from this phone?`,
      gt`Stops the server and deletes Ubuntu with everything in it, including the threads and agent accounts on this phone.`,
      [
        { text: gt`Cancel`, style: "cancel" },
        {
          text: gt`Remove`,
          style: "destructive",
          onPress: () =>
            void run("remove", async () => {
              if (settings) setPhoneServerSettings({ ...settings, autoStart: false });
              const stillListed = await releasePhoneSharing();
              await stopPhoneServerWhenSettled();
              await native.remove();
              await forgetDeviceServer();
              if (stillListed) Dialog.alert(gt`Removed from this phone`, stillListed);
              navigation.goBack();
            }),
        },
      ],
    );

  const pair = () =>
    confirmPhoneServerReplacement(DEVICE_SERVER_PORT, locale, () => {
      void run("connect", () => connectPhoneServer(DEVICE_SERVER_PORT));
    });
  const login = (provider: LoginProvider) =>
    void run("login", async () => {
      await requestNotifications();
      native.startLogin(provider);
    });
  const logout = (provider: LoginProvider) =>
    void run(provider, async () => {
      if ((await native.logout(provider)) !== 0)
        throw new Error(gt`Could not sign out. Try again.`);
      inspect();
      if (connected && settings) await refreshPhoneProviders(settings.environmentId);
    });
  const serverError =
    !connected && environment?.isEnabled
      ? (runtime.error ?? runtimeConnectionErrorText(environment, m))
      : null;
  const failure = error ?? (status.job?.kind === "provider" ? status.job.error : null);
  const accountProps = {
    status,
    inspection,
    disabled,
    login,
    logout: (provider: LoginProvider) => {
      Dialog.alert(
        gt`Sign out?`,
        gt`Running threads sharing this sign-in on ${{ environment: environment?.environmentLabel ?? gt`Phone server` }} will stop. Thread history is kept.`,
        [
          { text: gt`Cancel`, style: "cancel" },
          { text: gt`Sign out`, style: "destructive", onPress: () => logout(provider) },
        ],
      );
    },
  };
  return (
    <SettingsScreen title={gt`Run on this phone`}>
      <ScreenScrollView
        contentInsetAdjustmentBehavior="automatic"
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        <SettingsSection title={gt`Phone server`}>
          <View className="gap-3 p-4">
            {!status.installed ? (
              <>
                <StepText>
                  <T>
                    Install Ubuntu and T3 Code, then choose which agents to install. Use Wi-Fi for
                    the download.
                  </T>
                </StepText>
                <InstallStepBody
                  status={status}
                  busy={busy === "install"}
                  onInstall={() => void install()}
                  onCancel={() => native.cancelJob()}
                />
              </>
            ) : connected && environment ? (
              <Text className="text-base font-t3-medium text-foreground">
                {gt`Connected as ${{ environment: environment.environmentLabel }}`}
              </Text>
            ) : environment && !environment.isEnabled ? (
              <Button
                label={gt`Turn on`}
                disabled={disabled}
                onPress={() => void onSetEnvironmentEnabled(environment.environmentId, true)}
              />
            ) : settings && environment?.connectionState === "unsupported" ? (
              <>
                {serverError ? <StepText>{serverError}</StepText> : null}
                <Button
                  label={gt`Open settings`}
                  tone="primary"
                  onPress={() =>
                    navigation.navigate("SettingsEnvironmentDetail", {
                      environmentId: settings.environmentId,
                    })
                  }
                />
              </>
            ) : settings && environment ? (
              <SavedServer
                environmentId={settings.environmentId}
                error={serverError}
                disabled={disabled}
                starting={
                  runtime.starting ||
                  busy === "connect" ||
                  environment.connectionState === "connecting"
                }
                running={status.serverRunning}
                start={() => void run("start", () => startAndReconnectPhoneServer(settings))}
                pair={pair}
              />
            ) : (
              <>
                <StepText>
                  <T>Starts T3 Code's server on this phone and adds it to your environments.</T>
                </StepText>
                <Button
                  label={gt`Connect`}
                  tone="primary"
                  disabled={disabled}
                  loading={busy === "connect"}
                  onPress={pair}
                />
              </>
            )}
            {inspection?.t3Version ? (
              <StepText>{`T3 Code ${inspection.t3Version}`}</StepText>
            ) : null}
          </View>
          {previousVersion &&
          settings &&
          environment?.isEnabled &&
          !connected &&
          !status.serverRunning ? (
            <ListRow
              icon="arrow.clockwise"
              label={gt`Restore T3 Code ${{ version: previousVersion }}`}
              description={gt`Only starts the previous server if it can read your current database.`}
              disabled={disabled}
              onPress={() =>
                void run("restore", () => updatePhoneServer(settings, "restore").finally(inspect))
              }
            />
          ) : null}
        </SettingsSection>

        {failure && (status.installed || failure !== status.job?.error) ? (
          <View className="gap-2 px-2">
            <Text selectable className="text-sm text-danger-foreground">
              {failure}
            </Text>
            {status.installed && !inspection ? (
              <Button
                label={gt`Try again`}
                onPress={() => {
                  setError(null);
                  inspect();
                }}
              />
            ) : null}
          </View>
        ) : null}

        {status.installed && status.job?.running ? (
          <View className="gap-2 px-2">
            <StepText>{jobStepTitle(status.job, m)}</StepText>
            <Button label={gt`Cancel`} tone="text" onPress={() => native.cancelJob()} />
          </View>
        ) : null}

        {status.installed ? (
          <SettingsSection title={gt`Providers`}>
            {connected && settings && environment ? (
              <PhoneProviders
                {...accountProps}
                environmentId={settings.environmentId}
                label={environment.environmentLabel}
                run={run}
              />
            ) : (
              <>
                <View className="p-4">
                  <StepText>
                    <T>
                      Connect the server to install agents. Signing in does not change your T3
                      connection.
                    </T>
                  </StepText>
                </View>
                {inspection?.claudeVersion ? (
                  <LocalAccount {...accountProps} provider="claudeAgent" />
                ) : null}
                {inspection?.museVersion ? (
                  <LocalAccount {...accountProps} provider="muse" />
                ) : null}
              </>
            )}
          </SettingsSection>
        ) : null}

        {connected && settings ? (
          <PhoneSharingSection environmentId={settings.environmentId} />
        ) : null}

        {status.installed ? (
          <SettingsSection
            title={gt`Keep it running`}
            footer={gt`While the server runs, T3 Code shows a notification and keeps the phone awake. Android may stop agents when many processes run; the child process setting lifts that limit.`}
          >
            <ListRow
              icon="internaldrive"
              label={gt`Phone storage`}
              description={
                status.storageAccess ? gt`Allowed` : gt`Not allowed. Agents can't reach your files.`
              }
              onPress={() => void requestStorageAccess()}
            />
            {status.storageAccess ? (
              <ListRow
                icon="folder"
                label={gt`Test phone storage`}
                description={gt`Create, read and delete a temporary file in Downloads from Ubuntu.`}
                disabled={disabled}
                onPress={() =>
                  void run("storage", async () => {
                    await native.checkStorage();
                    Dialog.alert(
                      gt`Phone storage`,
                      gt`Ubuntu can read and write files in Downloads. Keep Git repositories in Ubuntu home.`,
                    );
                  })
                }
              />
            ) : null}
            <ListRow
              icon="bolt.circle"
              label={gt`Battery use`}
              description={gt`Set T3 Code to Unrestricted if the server stops with the screen off.`}
              onPress={() => void Linking.openSettings()}
            />
            <ListRow
              icon="terminal"
              label={gt`Child process limit`}
              description={gt`In Developer options, turn on "Disable child process restrictions".`}
              onPress={() => native.openDeveloperSettings()}
            />
          </SettingsSection>
        ) : null}

        {status.installed ? (
          <SettingsSection>
            <ListRow
              icon="exclamationmark.shield"
              label={gt`Agent access`}
              description={gt`Location, contacts, messages and more: ask, allow or never`}
              onPress={() => navigation.navigate("AgentAccess")}
            />
          </SettingsSection>
        ) : null}

        {status.installed || status.job !== null ? (
          <SettingsSection title={gt`Manage`}>
            <ListRow
              icon="terminal"
              label={showLog ? gt`Hide log` : gt`Show log`}
              description={installing ? gt`Setup output` : gt`Setup output and the server's log`}
              onPress={() => setShowLog((value) => !value)}
            />
            {showLog ? <LogView installing={installing} /> : null}
            {status.installed ? (
              <ListRow
                icon="arrow.clockwise"
                label={gt`Reinstall`}
                description={gt`Deletes everything on this phone's server and installs it again.`}
                disabled={disabled}
                onPress={reinstall}
              />
            ) : null}
            <ListRow
              icon="trash"
              label={gt`Remove from this phone`}
              description={gt`Stops the server and deletes Ubuntu and everything in it.`}
              disabled={disabled}
              onPress={remove}
            />
          </SettingsSection>
        ) : null}
      </ScreenScrollView>
    </SettingsScreen>
  );
}

function InstallStepBody(props: {
  readonly status: DeviceRuntimeStatus;
  readonly busy: boolean;
  readonly onInstall: () => void;
  readonly onCancel: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const job = props.status.job;
  if (job?.running) {
    return (
      <>
        <StepText>
          {gt`Step ${{ number: job.stepNumber }} of ${{ count: job.stepCount }}: ${{ title: jobStepTitle(job, m) }}. It takes a few minutes; you can leave T3 Code, and a notification shows the progress.`}
        </StepText>
        <Button label={gt`Cancel`} tone="text" onPress={props.onCancel} />
      </>
    );
  }
  return (
    <>
      {job?.error ? (
        <Text selectable className="text-sm text-danger-foreground">
          {job.error}
        </Text>
      ) : null}
      <StepText>
        <T>
          It runs in the background, with a notification. Running it again skips finished parts.
        </T>
      </StepText>
      <Button
        label={job?.error ? gt`Try again` : gt`Install`}
        tone="primary"
        loading={props.busy}
        onPress={props.onInstall}
      />
    </>
  );
}

function SavedServer(props: {
  readonly environmentId: EnvironmentId;
  readonly error: string | null;
  readonly disabled: boolean;
  readonly starting: boolean;
  readonly running: boolean;
  readonly start: () => void;
  readonly pair: () => void;
}) {
  const gt = useGT();
  const state = useAtomValue(environmentCatalog.stateAtom(props.environmentId));
  const rejected =
    AsyncResult.isSuccess(state) && state.value.lastFailure?.reason === "authentication";
  return (
    <>
      {props.error && !props.starting ? (
        <Text selectable className="text-sm text-danger-foreground">
          {props.error}
        </Text>
      ) : null}
      {rejected ? (
        <StepText>
          <T>
            Pair this app with the phone server again. Your threads and agent accounts will stay on
            the phone.
          </T>
        </StepText>
      ) : null}
      <Button
        label={rejected ? gt`Pair again` : props.running ? gt`Reconnect` : gt`Start server`}
        tone="primary"
        disabled={props.disabled}
        loading={props.starting}
        onPress={rejected ? props.pair : props.start}
      />
      {!rejected && props.error && props.running ? (
        <Button label={gt`Pair again`} tone="text" disabled={props.disabled} onPress={props.pair} />
      ) : null}
    </>
  );
}

interface AccountProps {
  readonly status: DeviceRuntimeStatus;
  readonly inspection: DeviceRuntimeInspection | null;
  readonly disabled: boolean;
  readonly login: (provider: LoginProvider) => void;
  readonly logout: (provider: LoginProvider) => void;
}

function PhoneProviders(
  props: AccountProps & {
    readonly environmentId: EnvironmentId;
    readonly label: string;
    readonly run: (label: string, action: () => Promise<unknown>) => Promise<void>;
  },
) {
  const gt = useGT();
  const navigation = useNavigation();
  const { environmentId, inspection } = props;
  const config = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const canManage = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const mutate = useAtomCommand(serverEnvironment.mutateProviderInstance);
  const canMutate = useAtomValue(
    serverEnvironment.mutateProviderInstance.permissionAtom(environmentId),
  );
  if (!config)
    return (
      <View className="p-4">
        <StepText>
          <T>Checking…</T>
        </StepText>
      </View>
    );
  const providers = config.providers.filter(
    (provider) =>
      provider.instanceId === defaultInstanceIdForDriver(provider.driver) &&
      isManagedDriverAllowed(config.managedPolicy, provider.driver),
  );
  if (!canManage)
    return (
      <View className="p-4">
        <StepText>{gt`This connection does not have permission to manage the environment.`}</StepText>
      </View>
    );
  const ready = providers.some(
    (provider) =>
      provider.enabled &&
      provider.installed &&
      (provider.driver === "muse"
        ? inspection?.museSavedLogin
        : provider.driver === "claudeAgent"
          ? inspection?.claudeSignedIn && provider.auth.status !== "unauthenticated"
          : provider.driver === "codex" && provider.auth.status === "authenticated"),
  );
  const row = (provider: ServerProvider) => {
    const driver: string = provider.driver;
    if (driver !== "codex" && driver !== "claudeAgent" && driver !== "muse") return null;
    const name =
      provider.displayName ??
      (driver === "codex" ? "Codex" : driver === "muse" ? "Muse Code" : "Claude Code");
    const toggle = planProviderEnabledToggle({
      provider,
      providerInstances: config.settings.providerInstances,
      policy: config.managedPolicy,
    });
    const installed =
      driver === "codex"
        ? provider.installed || inspection?.codexInstalled
        : provider.installed ||
          (driver === "muse" ? inspection?.museVersion : inspection?.claudeVersion);
    if (!installed || !toggle.enabled) {
      const enable = !toggle.enabled;
      return (
        <View key={driver} className="gap-2 p-4">
          <Text className="text-base font-t3-medium text-foreground">{name}</Text>
          <Button
            label={installed ? gt`Turn on` : gt`Install`}
            accessibilityLabel={
              installed ? gt`Turn on ${{ provider: name }}` : gt`Install ${{ provider: name }}`
            }
            disabled={props.disabled || (enable && (!canMutate || !toggle.mutation))}
            onPress={() =>
              void props.run(driver, async () => {
                if (!installed)
                  await requireDeviceRuntime().installProvider(
                    driver === "claudeAgent" ? "claude-code" : driver,
                  );
                if (enable && toggle.mutation) {
                  const result = await mutate({
                    environmentId,
                    input: { patch: {}, providerInstanceMutation: toggle.mutation },
                  });
                  if (AsyncResult.isFailure(result)) throw squashAtomCommandFailure(result);
                }
                await refreshPhoneProviders(environmentId);
              })
            }
          />
        </View>
      );
    }
    if (driver === "codex")
      return (
        <ProviderAccount key={driver} environment={props} provider={provider} divider={false} />
      );
    return (
      <LocalAccount
        key={driver}
        {...props}
        provider={driver}
        signedOut={provider.auth.status === "unauthenticated"}
      />
    );
  };
  return (
    <>
      {!inspection ? (
        <View className="p-4">
          <StepText>
            <T>Checking…</T>
          </StepText>
        </View>
      ) : (
        providers.map(row)
      )}
      {ready ? (
        <View className="px-4 pb-4">
          <Button
            label={gt`Start a thread`}
            tone="primary"
            onPress={() => navigation.navigate("NewTaskProject")}
          />
        </View>
      ) : null}
    </>
  );
}

function LocalAccount(
  props: AccountProps & { readonly provider: LoginProvider; readonly signedOut?: boolean },
) {
  const gt = useGT();
  const { provider, inspection } = props;
  const claude = provider === "claudeAgent";
  const name = claude ? "Claude Code" : "Muse Code";
  const version = claude ? inspection?.claudeVersion : inspection?.museVersion;
  const signedIn = props.signedOut
    ? false
    : claude
      ? inspection?.claudeSignedIn
      : inspection?.museSavedLogin;
  const login = props.status.login?.provider === provider ? props.status.login : null;
  const active =
    login?.state === "starting" || login?.state === "browser" || login?.state === "deviceCode";
  return (
    <View className="gap-2 p-4">
      <Text className="text-base font-t3-medium text-foreground">{name}</Text>
      {version ? <StepText>{version}</StepText> : null}
      {active ? (
        <LoginPrompt login={login} />
      ) : (
        <>
          {login?.state === "failed" ? (
            <Text selectable className="text-sm text-danger-foreground">
              {login.message}
            </Text>
          ) : null}
          <StepText>
            {signedIn
              ? claude
                ? inspection?.claudePlan
                  ? gt`Signed in · ${{ plan: inspection.claudePlan }}`
                  : gt`Signed in`
                : gt`Login saved`
              : signedIn === false
                ? gt`Signed out. Sign in to use ${{ provider: name }} on this phone.`
                : gt`Couldn't verify sign-in.`}
          </StepText>
          <View className="flex-row flex-wrap gap-2">
            <Button
              label={signedIn ? gt`Change account` : gt`Sign in`}
              accessibilityLabel={
                signedIn ? gt`Change account` : gt`Sign in to ${{ provider: name }}`
              }
              disabled={props.disabled}
              onPress={() => props.login(provider)}
            />
            {signedIn ? (
              <Button
                label={gt`Sign out`}
                tone="text"
                disabled={props.disabled}
                onPress={() => props.logout(provider)}
              />
            ) : null}
          </View>
        </>
      )}
    </View>
  );
}

function LoginPrompt({ login }: { readonly login: NonNullable<DeviceRuntimeStatus["login"]> }) {
  const native = requireDeviceRuntime();
  const gt = useGT();
  const [code, setCode] = useState("");
  if (login.state === "deviceCode") {
    return (
      <>
        <Text
          selectable
          className="text-base text-foreground"
        >{gt`Enter or confirm this code in your browser: ${{ code: login.code }}`}</Text>
        <Button
          label={gt`Open sign-in page`}
          tone="primary"
          onPress={() => void Linking.openURL(login.url)}
        />
        <Button label={gt`Cancel`} tone="text" onPress={() => native.cancelLogin()} />
      </>
    );
  }
  if (login.state === "browser") {
    const manualUrl = login.manualUrl ?? "";
    return (
      <>
        <StepText>
          <T>
            Sign in in your browser. If it shows a code instead of coming back here, copy it and
            paste it below.
          </T>
        </StepText>
        <AppTextInput
          accessibilityLabel={gt`Sign-in code`}
          autoCapitalize="none"
          autoCorrect={false}
          placeholder={gt({ context: "sign-in code" })`Code`}
          value={code}
          onChangeText={setCode}
        />
        <View className="flex-row flex-wrap gap-2">
          <Button
            label={gt`Submit code`}
            tone="primary"
            disabled={code.trim().length === 0}
            onPress={() => {
              native.submitLoginCode(code);
              setCode("");
            }}
          />
          {login.manualUrl ? (
            <Button
              label={gt`Open again`}
              tone="text"
              onPress={() => void Linking.openURL(manualUrl)}
            />
          ) : null}
          <Button label={gt`Cancel`} tone="text" onPress={() => native.cancelLogin()} />
        </View>
      </>
    );
  }
  return (
    <>
      <StepText>
        <T>Starting sign-in…</T>
      </StepText>
      <Button label={gt`Cancel`} tone="text" onPress={() => native.cancelLogin()} />
    </>
  );
}

function LogView(props: { readonly installing: boolean }) {
  const native = requireDeviceRuntime();
  const job = native.getJobLog().slice(-60).join("\n");
  const server = props.installing ? "" : native.serverLog(40);
  return (
    <View className="gap-2 px-4 pb-3">
      {job ? (
        <Text selectable className="font-mono text-[11px] leading-4 text-foreground-muted">
          {job}
        </Text>
      ) : null}
      {server ? (
        <Text selectable className="font-mono text-[11px] leading-4 text-foreground-muted">
          {server}
        </Text>
      ) : null}
      {!job && !server ? (
        <StepText>
          <T>Nothing logged yet.</T>
        </StepText>
      ) : null}
    </View>
  );
}

function StepText(props: { readonly children: ReactNode }) {
  return <Text className="text-sm leading-normal text-foreground-muted">{props.children}</Text>;
}

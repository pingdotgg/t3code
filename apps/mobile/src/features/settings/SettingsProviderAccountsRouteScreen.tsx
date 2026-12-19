import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { useMessages, T, useGT, Var } from "gt-react-native";
import * as Dialog from "../../components/ui/Dialog";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthProvidersManageScope,
  isManagedDriverAllowed,
  PROVIDER_DISPLAY_NAMES,
  type ProviderAuthResponse,
  type ProviderInstallState,
  type ServerProvider,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { useRef, useState, type ReactNode } from "react";
import { Pressable, ScrollView, TextInput, useWindowDimensions, View } from "react-native";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import type { MenuAction } from "@react-native-menu/menu";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { ProviderIcon } from "../../components/ProviderIcon";
import { AppText as Text } from "../../components/ui/AppText";
import { ControlPill } from "../../components/ui/ControlPill";
import { Menu } from "../../components/ui/Menu";
import { Progress } from "../../components/ui/Progress";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { environmentPresentations } from "../../state/presentation";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentsWithScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { ListActionRow as SettingsActionRow } from "../../components/ui/ListActionRow";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import {
  antigravitySetupView,
  planProviderEnabledToggle,
  type AntigravitySetupView,
} from "./antigravity-setup";
import { AddClaudeAccount, ClaudeAccount } from "./ClaudeAccounts";
import { CLAUDE_DRIVER } from "./claude-accounts";
import { useSettingsEnvironmentFilter, type SettingsTarget } from "./settings-environment-filter";

export function SettingsProviderAccountsRouteScreen() {
  const gt = useGT();
  const environmentMenu = useSettingsEnvironmentMenu();
  const { selectedTargets } = useSettingsEnvironmentFilter();
  const permittedEnvironments = useEnvironmentsWithScope(selectedTargets, AuthProvidersManageScope);
  const providersByEnvironment = useAtomValue(environmentPresentations.providersByEnvironmentAtom);
  const insets = useSafeAreaInsets();
  return (
    <SettingsScreen title={gt`Providers`} menus={[environmentMenu]}>
      <ScreenScrollView
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {selectedTargets.length === 0 ? (
          <Text className="text-foreground-muted">
            <T>Select a connected environment.</T>
          </Text>
        ) : (
          selectedTargets.map((environment) => (
            <SettingsSection key={environment.environmentId} title={environment.label}>
              {!permittedEnvironments.has(environment.environmentId) ? (
                <View className="gap-1 p-4">
                  <Text className="text-base text-foreground">
                    <T>Limited permissions</T>
                  </Text>
                  <Text className="text-sm text-foreground-muted">
                    {gt`This session can view ${{ environment: environment.label }}'s providers but can't change their settings.`}
                  </Text>
                </View>
              ) : (
                <EnvironmentProviders
                  environment={environment}
                  providers={managedProviders(environment, providersByEnvironment)}
                />
              )}
            </SettingsSection>
          ))
        )}
      </ScreenScrollView>
    </SettingsScreen>
  );
}

function EnvironmentProviders({
  environment,
  providers,
}: {
  readonly environment: SettingsTarget;
  readonly providers: ReadonlyArray<ServerProvider>;
}) {
  const accounts = providers.filter(canManageProvider);
  // Claude on an older server has no in-app sign-in; each account is its own instance on a signed-in config folder.
  const claudeAccounts = providers.filter(
    (provider) => provider.driver === CLAUDE_DRIVER && !canManageProvider(provider),
  );
  const canAddClaude = isManagedDriverAllowed(
    environment.serverConfig.managedPolicy,
    CLAUDE_DRIVER,
  );
  return (
    <>
      {accounts.map((provider, index) =>
        provider.driver === "antigravity" ? (
          <AntigravityProviderAccount
            key={provider.instanceId}
            environment={environment}
            provider={provider}
            divider={index > 0}
          />
        ) : (
          <ProviderAccount
            key={provider.instanceId}
            environment={environment}
            provider={provider}
            divider={index > 0}
          />
        ),
      )}
      {accounts.length === 0 && claudeAccounts.length === 0 ? (
        <Text className="p-4 text-foreground-muted">
          <T>Configure a provider with in-app sign-in in web or desktop Settings.</T>
        </Text>
      ) : null}
      {claudeAccounts.map((provider, index) => (
        <ClaudeAccount
          key={provider.instanceId}
          environment={environment}
          provider={provider}
          divider={accounts.length + index > 0}
        />
      ))}
      {canAddClaude ? <AddClaudeAccount environment={environment} /> : null}
    </>
  );
}

/** Providers the environment's managed policy allows; the rest cannot run or sign in. */
function managedProviders(
  environment: SettingsTarget,
  providersByEnvironment: ReadonlyMap<string, ReadonlyArray<ServerProvider>>,
) {
  return (providersByEnvironment.get(environment.environmentId) ?? []).filter((provider) =>
    isManagedDriverAllowed(environment.serverConfig.managedPolicy, provider.driver),
  );
}

function canManageProvider(provider: ServerProvider) {
  return Boolean(
    provider.setup?.canAuthenticate || (provider.driver === "acpRegistry" && provider.installed),
  );
}

type CommandRequest = () => Promise<AtomCommandResult<unknown, unknown>>;

/** Turning on, installing and removing the runtime, as desktop's Antigravity setup section does. */
interface ProviderSetupControls {
  /** The device-wide setting, which a project override can differ from. */
  readonly enabled: boolean;
  readonly view: AntigravitySetupView;
  readonly installation: ProviderInstallState | null;
  readonly queryError: string | null;
  readonly install: CommandRequest;
  readonly cancelInstall: CommandRequest | null;
  readonly removeRuntime: CommandRequest;
  /** Turns the instance on when it is off and off when it is on; null when a managed policy pins it. */
  readonly toggleEnabled: CommandRequest | null;
}

function AntigravityProviderAccount({
  environment,
  provider,
  divider,
}: {
  readonly environment: SettingsTarget;
  readonly provider: ServerProvider;
  readonly divider: boolean;
}) {
  const environmentId = environment.environmentId;
  const instanceId = provider.instanceId;
  const target = { environmentId, input: { instanceId } };
  const installQuery = useEnvironmentQuery(serverEnvironment.providerInstallState(target));
  const options = { reportFailure: false, reportDefect: false };
  const startInstall = useAtomCommand(serverEnvironment.startProviderInstall, options);
  const cancelInstall = useAtomCommand(serverEnvironment.cancelProviderInstall, options);
  const removeInstall = useAtomCommand(serverEnvironment.removeProviderInstallation, options);
  const mutateInstance = useAtomCommand(serverEnvironment.mutateProviderInstance, options);
  const { providerInstances } = environment.serverConfig.settings;
  const installation = installQuery.data;
  const operationId = installation?.operationId;
  const toggle = planProviderEnabledToggle({
    provider,
    providerInstances,
    policy: environment.serverConfig.managedPolicy,
  });
  const { mutation } = toggle;
  const view = antigravitySetupView({
    provider,
    instance: providerInstances[instanceId],
    installation,
  });
  const setup: ProviderSetupControls = {
    enabled: toggle.enabled,
    view,
    // Every instance without a custom executable shares one managed install.
    installation: view.managesRuntime ? installation : null,
    queryError: installQuery.error,
    install: () => startInstall(target),
    cancelInstall:
      view.managesRuntime && operationId
        ? () => cancelInstall({ environmentId, input: { instanceId, operationId } })
        : null,
    removeRuntime: () => removeInstall(target),
    toggleEnabled: mutation
      ? () =>
          mutateInstance({
            environmentId,
            input: { patch: {}, providerInstanceMutation: mutation },
          })
      : null,
  };
  return (
    <ProviderAccount
      environment={environment}
      provider={provider}
      divider={divider}
      setup={setup}
    />
  );
}

export function ProviderAccount({
  environment,
  provider,
  divider,
  setup,
}: {
  readonly environment: Pick<SettingsTarget, "environmentId" | "label">;
  readonly provider: ServerProvider;
  readonly divider: boolean;
  readonly setup?: ProviderSetupControls;
}) {
  const m = useMessages();
  const gt = useGT();
  const environmentId = environment.environmentId;
  const instanceId = provider.instanceId;
  const target = { environmentId, input: { instanceId } };
  const auth = useEnvironmentQuery(serverEnvironment.providerAuthState(target));
  const options = { reportFailure: false, reportDefect: false };
  const start = useAtomCommand(serverEnvironment.startProviderAuth, options);
  const respond = useAtomCommand(serverEnvironment.respondProviderAuth, options);
  const complete = useAtomCommand(serverEnvironment.completeProviderAuth, options);
  const cancel = useAtomCommand(serverEnvironment.cancelProviderAuth, options);
  const logout = useAtomCommand(serverEnvironment.logoutProviderAuth, options);
  const removeMethod = useAtomCommand(serverEnvironment.removeProviderAuthMethod, options);
  const canRemoveMethod = useAtomValue(
    serverEnvironment.removeProviderAuthMethod.permissionAtom(environmentId),
  );
  // Matches ListRowLayout: large text stacks the action below instead of squeezing the status.
  const stacked = useWindowDimensions().fontScale >= 1.5;
  const [pending, setPending] = useState(false);
  const pendingRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [draft, setDraft] = useState({ id: "", values: {} as Record<string, string> });
  const state = auth.data;
  const interaction = state?.interaction;
  const draftId = `${state?.flowId ?? ""}:${interaction?.id ?? ""}`;
  const values = draft.id === draftId ? draft.values : {};
  const active =
    state?.phase === "starting" || state?.phase === "waiting" || state?.phase === "verifying";
  const installation = setup?.installation ?? null;
  const installActive = setup?.view.installActive ?? false;
  // A project can turn the provider on while it stays off device-wide; the server then runs it, so
  // the row keeps its account controls and only the on/off toggle reads the device setting.
  const deviceEnabled = setup?.enabled ?? provider.enabled;
  // Another client's sign-in shows as active with no flow this session can cancel.
  const ownSignIn = active && Boolean(state?.flowId);
  const signedIn =
    provider.auth.status === "authenticated" ||
    (provider.auth.status === "unknown" && state?.phase === "succeeded");
  const isDiscovering =
    provider.driver === "acpRegistry" &&
    !active &&
    !signedIn &&
    !auth.error &&
    state?.methods === undefined;
  const needsExternalSetup =
    !active &&
    !signedIn &&
    (provider.setup?.canAuthenticate === false ||
      (provider.driver === "acpRegistry" && state?.methods?.length === 0));
  const url =
    interaction?.type === "browser" || interaction?.type === "deviceCode"
      ? interaction.url
      : state?.authorizationUrl;
  const disabled = pending || auth.error !== null || isDiscovering;
  async function run(command: () => Promise<AtomCommandResult<unknown, unknown>>) {
    if (pendingRef.current) return false;
    pendingRef.current = true;
    setPending(true);
    setError(null);
    const result = await command();
    pendingRef.current = false;
    setPending(false);
    if (result._tag === "Success") return true;
    if (!isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setError(
        failure instanceof Error
          ? (errorDisplayMessage(failure, m) ?? failure.message)
          : gt`Could not update provider sign-in.`,
      );
    }
    return false;
  }
  function send(response: ProviderAuthResponse) {
    if (!state?.flowId || !interaction) return Promise.resolve(false);
    return run(() =>
      respond({
        environmentId,
        input: { instanceId, flowId: state.flowId!, interactionId: interaction.id, response },
      }),
    );
  }
  const callbackIsCode = interaction?.type === "browser" && interaction.callbackKind === "code";
  function field(name: string, label: string, secret: boolean) {
    const oneTimeCode = name === "callback" && callbackIsCode;
    return (
      <TextInput
        accessibilityLabel={label}
        className="rounded-lg border border-border-subtle px-3 py-2 text-base text-foreground"
        placeholderTextColorClassName="accent-foreground-muted"
        placeholder={label}
        secureTextEntry={secret}
        autoComplete={oneTimeCode ? "off" : undefined}
        textContentType={oneTimeCode ? "none" : undefined}
        importantForAutofill={oneTimeCode ? "no" : undefined}
        autoCapitalize="none"
        autoCorrect={false}
        editable={!disabled}
        maxLength={secret && interaction?.type === "terminal" ? 4_095 : 16_384}
        value={values[name] ?? ""}
        onChangeText={(value) => setDraft({ id: draftId, values: { ...values, [name]: value } })}
      />
    );
  }
  const providerName = PROVIDER_DISPLAY_NAMES[provider.driver] ?? provider.driver;
  const name = provider.displayName ?? providerName;
  const email = signedIn && !active && provider.enabled ? provider.auth.email?.trim() : undefined;
  const methods = state?.methods ?? [];
  // The status line says why a provider that is missing or turned off can't sign in.
  const canSignIn =
    !active &&
    !needsExternalSetup &&
    provider.setup?.canAuthenticate !== false &&
    provider.enabled &&
    provider.installed &&
    !installActive;
  const signInDisabled = disabled || state === null;
  const canSignOut =
    !active && signedIn && (provider.auth.canLogout ?? provider.setup?.canAuthenticate);
  const showCallback =
    Boolean(url) && (interaction?.type === "browser" ? interaction.acceptsCallback : !interaction);
  const usesCredentials =
    provider.driver === "antigravity" &&
    (provider.auth.type === "gemini-api-key" || provider.auth.type === "agent-platform");
  const downloadFraction =
    installation?.phase === "downloading" &&
    installation.totalBytes !== null &&
    installation.totalBytes > 0
      ? installation.downloadedBytes / installation.totalBytes
      : null;
  const megabytes = (bytes: number) => (bytes / 1_000_000).toFixed(1);
  // An install can run while the provider is off, e.g. one another client started.
  const installProgress =
    installation?.phase === "downloading"
      ? installation.totalBytes === null
        ? gt`Downloading ${{ downloaded: megabytes(installation.downloadedBytes) }} MB`
        : gt`Downloading ${{ downloaded: megabytes(installation.downloadedBytes) }} MB of ${{ total: megabytes(installation.totalBytes) }} MB`
      : installation?.phase === "extracting"
        ? gt`Extracting ${{ provider: name }}…`
        : installation?.phase === "verifying"
          ? gt`Checking the download…`
          : null;
  const installFailed =
    (installation?.phase === "failed" || installation?.phase === "cancelled") &&
    installation.message
      ? installation.message
      : null;
  const missingRuntime =
    !setup || !provider.enabled || !setup.view.managesRuntime || setup.view.installed
      ? null
      : installation === null
        ? gt`Checking for ${{ provider: name }}…`
        : (installFailed ??
          (installation.totalBytes
            ? gt`Not installed · ${{ size: Math.ceil(installation.totalBytes / 1_000_000) }} MB download`
            : gt`Not installed`));
  // A failed update keeps the previous runtime, so the row stays usable and says why below it.
  const updateFailed = setup?.view.installed && !installProgress ? installFailed : null;
  // A missing runtime outranks an old sign-in result: nothing can sign in until it installs.
  const status = ownSignIn
    ? state.message
    : installProgress !== null
      ? installProgress
      : active
        ? state.message
        : missingRuntime !== null
          ? missingRuntime
          : state?.phase === "failed" || state?.phase === "cancelled"
            ? state.message
            : !provider.enabled
              ? gt`Turned off`
              : signedIn
                ? gt`Signed in`
                : isDiscovering
                  ? gt`Discovering sign-in methods…`
                  : needsExternalSetup
                    ? gt`No in-app sign-in advertised. Follow the provider's docs to finish setup.`
                    : !provider.installed
                      ? gt`Not installed`
                      : usesCredentials
                        ? gt`Connect to load models`
                        : gt`Not signed in`;
  // A provider with several sign-in methods picks one from a menu on the same control.
  const methodActions: MenuAction[] = methods.map((method) => ({
    id: `method:${method.id}`,
    title: method.name,
  }));
  const removableMethods = methods.filter((method) => method.canRemove);
  const removeActions: MenuAction[] = removableMethods.length
    ? [
        {
          id: "remove",
          title: gt`Remove incomplete connection`,
          attributes: { disabled: disabled || active || !canRemoveMethod },
          subactions: removableMethods.map((method) => ({
            id: `remove:${method.id}`,
            title: method.name,
            attributes: { destructive: true, disabled: disabled || active || !canRemoveMethod },
          })),
        },
      ]
    : [];
  const setupDisabled = disabled || active || setup?.queryError != null;
  const installAction = provider.enabled ? (setup?.view.installAction ?? null) : null;
  const installLabel =
    installAction === "update"
      ? gt`Update ${{ provider: name }}`
      : installAction === "reinstall"
        ? gt`Reinstall ${{ provider: name }}`
        : installAction === "retry"
          ? gt`Retry installation`
          : installAction === "installManaged"
            ? gt`Install managed runtime`
            : gt`Install`;
  // Update and reinstall live in the menu; a missing runtime gets the row's main button.
  const setupActions: MenuAction[] =
    !setup || installActive
      ? []
      : !provider.enabled
        ? setup.view.canRemove
          ? [
              {
                id: "removeRuntime",
                title: gt`Remove downloaded runtime`,
                attributes: { destructive: true, disabled: setupDisabled },
              } satisfies MenuAction,
            ]
          : []
        : [
            ...(installAction === "update" ||
            installAction === "reinstall" ||
            installAction === "installManaged"
              ? [
                  {
                    id: "install",
                    title: installLabel,
                    attributes: { disabled: setupDisabled },
                  } satisfies MenuAction,
                ]
              : []),
            ...(setup.toggleEnabled
              ? [
                  {
                    id: "toggleEnabled",
                    title: deviceEnabled ? gt`Turn off` : gt`Turn on`,
                    attributes: { disabled: setupDisabled },
                  } satisfies MenuAction,
                ]
              : []),
            ...(setup.view.canRemove
              ? [
                  {
                    id: "removeRuntime",
                    title: gt`Remove downloaded runtime`,
                    attributes: { destructive: true, disabled: setupDisabled },
                  } satisfies MenuAction,
                ]
              : []),
          ];
  function removeRuntime() {
    if (!setup) return;
    Dialog.alert(
      gt`Remove downloaded runtime?`,
      gt`Remove the downloaded ${{ provider: name }} runtime from ${{ environment: environment.label }}? Google sign-in and thread history are kept.`,
      [
        { text: gt`Cancel`, style: "cancel" },
        {
          text: gt`Remove`,
          style: "destructive",
          onPress: () => {
            void run(setup.removeRuntime);
          },
        },
      ],
    );
  }
  function startSignIn(methodId?: string) {
    void run(() => start(methodId ? { environmentId, input: { instanceId, methodId } } : target));
  }
  function signOut() {
    Dialog.alert(
      gt`Sign out?`,
      gt`Running threads sharing this sign-in on ${{ environment: environment.label }} will stop. Thread history is kept.`,
      [
        { text: gt`Cancel`, style: "cancel" },
        {
          text: gt`Sign out`,
          style: "destructive",
          onPress: () => {
            void run(() => logout(target));
          },
        },
      ],
    );
  }
  function onMenuAction(id: string) {
    if (id === "install" || id === "toggleEnabled" || id === "removeRuntime") {
      if (!setup || setupDisabled) return;
      if (id === "install") void run(setup.install);
      else if (id === "toggleEnabled" && setup.toggleEnabled) void run(setup.toggleEnabled);
      else if (id === "removeRuntime") removeRuntime();
    } else if (id === "signOut") signOut();
    // iOS keeps a disabled submenu's children selectable, so sign-in guards here too.
    else if (signInDisabled) return;
    else if (id.startsWith("remove:")) {
      if (active || !canRemoveMethod) return;
      const methodId = id.slice("remove:".length);
      if (!removableMethods.some((method) => method.id === methodId)) return;
      void run(() => removeMethod({ environmentId, input: { instanceId, methodId } }));
    } else if (id.startsWith("method:")) startSignIn(id.slice("method:".length));
    else if (id === "change") startSignIn();
  }
  const accountActions: MenuAction[] = [
    ...removeActions,
    ...(canSignIn
      ? [
          {
            id: "change",
            title: gt`Change account`,
            image: "person.crop.circle",
            attributes: { disabled: signInDisabled },
            ...(methodActions.length > 1
              ? {
                  subactions: methodActions.map((action) => ({
                    ...action,
                    attributes: { disabled: signInDisabled },
                  })),
                }
              : {}),
          },
        ]
      : []),
    ...setupActions,
    ...(canSignOut
      ? [
          {
            id: "signOut",
            title: gt`Sign out`,
            image: "rectangle.portrait.and.arrow.right",
            attributes: { destructive: true, disabled: disabled || state === null },
          },
        ]
      : []),
  ];
  const optionsMenu = (actions: MenuAction[]) => (
    <Menu
      accessible
      accessibilityRole="button"
      accessibilityLabel={gt`${{ provider: name }} account options`}
      title={name}
      actions={actions}
      onPressAction={({ nativeEvent }) => onMenuAction(nativeEvent.event)}
    >
      <ControlPill icon="ellipsis" accessibilityLabel={gt`${{ provider: name }} account options`} />
    </Menu>
  );
  const withSetupMenu = (control: ReactNode) =>
    setupActions.length > 0 ? (
      <View className="flex-row items-center gap-2">
        {optionsMenu(setupActions)}
        {control}
      </View>
    ) : (
      control
    );
  const trailing = pending ? (
    <View className="h-11 w-11 items-center justify-center">
      <AppActivityIndicator colorClassName="accent-icon" />
    </View>
  ) : ownSignIn && state?.flowId ? (
    <ControlPill
      variant="pill"
      label={gt`Cancel`}
      accessibilityLabel={gt`Cancel ${{ provider: name }} sign-in`}
      disabled={disabled}
      onPress={() => {
        void run(() => cancel({ environmentId, input: { instanceId, flowId: state.flowId! } }));
      }}
    />
  ) : installActive ? (
    setup?.cancelInstall ? (
      <ControlPill
        variant="pill"
        label={gt`Cancel`}
        accessibilityLabel={gt`Cancel ${{ provider: name }} installation`}
        disabled={disabled}
        onPress={() => void run(setup.cancelInstall!)}
      />
    ) : null
  ) : setup && !provider.enabled ? (
    withSetupMenu(
      setup.toggleEnabled && !deviceEnabled ? (
        <ControlPill
          variant="primary"
          label={gt`Turn on`}
          accessibilityLabel={gt`Turn on ${{ provider: name }}`}
          disabled={setupDisabled}
          onPress={() => void run(setup.toggleEnabled!)}
        />
      ) : null,
    )
  ) : setup && !setup.view.installed ? (
    withSetupMenu(
      installAction === "install" || installAction === "retry" ? (
        <ControlPill
          variant="primary"
          label={installLabel}
          accessibilityLabel={
            installAction === "retry" ? installLabel : gt`Install ${{ provider: name }}`
          }
          disabled={setupDisabled}
          onPress={() => void run(setup.install)}
        />
      ) : null,
    )
  ) : needsExternalSetup && provider.setup?.documentationUrl ? (
    <ControlPill
      variant="pill"
      label={gt`Docs`}
      onPress={() => {
        void tryOpenExternalUrl(provider.setup!.documentationUrl!).then((opened) => {
          if (!opened) setError(gt`Could not open the provider docs.`);
        });
      }}
    />
  ) : signedIn && !active && accountActions.length > 0 ? (
    optionsMenu(accountActions)
  ) : canSignIn && !signedIn && methodActions.length > 1 && !signInDisabled ? (
    withSetupMenu(
      <Menu
        accessible
        accessibilityRole="button"
        accessibilityLabel={gt`Sign in to ${{ provider: name }}`}
        title={gt`Sign in with`}
        actions={[...methodActions, ...removeActions]}
        onPressAction={({ nativeEvent }) => onMenuAction(nativeEvent.event)}
      >
        <ControlPill
          variant="primary"
          label={gt`Sign in`}
          accessibilityLabel={gt`Sign in to ${{ provider: name }}`}
        />
      </Menu>,
    )
  ) : canSignIn && !signedIn ? (
    withSetupMenu(
      <ControlPill
        variant="primary"
        label={usesCredentials ? gt`Connect` : gt`Sign in`}
        accessibilityLabel={
          usesCredentials
            ? gt`Connect to ${{ provider: name }}`
            : gt`Sign in to ${{ provider: name }}`
        }
        disabled={signInDisabled}
        onPress={() => startSignIn()}
      />,
    )
  ) : !active && !signedIn && setupActions.length > 0 ? (
    optionsMenu(setupActions)
  ) : null;
  return (
    <View className={divider ? "border-t border-border-subtle" : undefined}>
      <View
        className={
          stacked
            ? "min-h-16 items-start gap-3 px-4 py-3"
            : "min-h-16 flex-row items-center gap-3 px-4 py-3"
        }
      >
        <View className="min-w-0 shrink grow flex-row items-center gap-3">
          <ProviderIcon provider={provider.driver} iconUrl={provider.iconUrl} size={22} />
          <ProviderAccountSummary
            key={email}
            name={name}
            status={
              name === providerName || provider.driver === "acpRegistry"
                ? status
                : [providerName, status].filter(Boolean).join(" · ")
            }
            email={email}
          />
        </View>
        {trailing}
      </View>
      {downloadFraction !== null ||
      updateFailed ||
      (ownSignIn && installActive) ||
      interaction?.type === "deviceCode" ||
      interaction?.type === "terminal" ||
      interaction?.type === "credentials" ||
      showCallback ||
      error ||
      auth.error ||
      setup?.queryError ? (
        <View className="gap-2 px-4 pb-3">
          {downloadFraction !== null ? (
            <Progress value={downloadFraction} label={gt`${{ provider: name }} download`} />
          ) : null}
          {ownSignIn && installActive && setup?.cancelInstall ? (
            <SettingsActionRow
              icon="xmark"
              label={gt`Cancel installation`}
              disabled={disabled}
              onPress={() => void run(setup.cancelInstall!)}
            />
          ) : null}
          {updateFailed ? (
            <Text textRole="footnote" className="text-foreground-muted">
              {updateFailed}
            </Text>
          ) : null}
          {interaction?.type === "deviceCode" ? (
            <Text selectable className="text-foreground">
              <T>
                Enter code <Var>{interaction.userCode}</Var> on the sign-in page.
              </T>
            </Text>
          ) : null}
          {interaction?.type === "terminal" ? (
            <>
              <ScrollView className="max-h-64" nestedScrollEnabled>
                <Text selectable className="font-mono text-sm text-foreground">
                  {interaction.output.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")}
                </Text>
              </ScrollView>
              {field("input", gt`Terminal response`, true)}
              <SettingsActionRow
                icon="arrow.up"
                label={gt`Send response`}
                disabled={disabled}
                onPress={() => {
                  void send({ type: "terminal", data: `${values.input ?? ""}\r` }).then((sent) => {
                    if (sent) setDraft({ id: "", values: {} });
                  });
                }}
              />
            </>
          ) : null}
          {interaction?.type === "credentials" ? (
            <>
              {interaction.fields.map((entry) => (
                <View key={entry.name}>{field(entry.name, entry.label, entry.secret)}</View>
              ))}
              <SettingsActionRow
                icon="person.crop.circle"
                label={gt`Connect`}
                disabled={disabled}
                onPress={() => {
                  void send({ type: "credentials", values }).then((sent) => {
                    if (sent) setDraft({ id: "", values: {} });
                  });
                }}
              />
            </>
          ) : null}
          {showCallback ? (
            <>
              {callbackIsCode
                ? field("callback", gt`Paste the code`, true)
                : field("callback", gt`Final localhost URL`, false)}
              <SettingsActionRow
                icon="arrow.right"
                label={gt`Continue`}
                disabled={disabled || !values.callback?.trim()}
                onPress={() => {
                  if (!state?.flowId) return;
                  void run(() =>
                    complete({
                      environmentId,
                      input: { instanceId, flowId: state.flowId!, callbackUrl: values.callback! },
                    }),
                  ).then((sent) => {
                    if (sent) setDraft({ id: "", values: {} });
                  });
                }}
              />
            </>
          ) : null}
          {error || auth.error || setup?.queryError ? (
            <Text accessibilityRole="alert" className="text-danger-foreground">
              {error ?? auth.error ?? setup?.queryError}
            </Text>
          ) : null}
        </View>
      ) : null}
      {url ? (
        <SettingsActionRow
          icon="globe"
          label={gt`Open sign-in page`}
          disabled={disabled}
          onPress={() => {
            void (async () => {
              if (
                interaction?.type === "browser" &&
                interaction.requiresConsent &&
                !(await send({ type: "browser", action: "accept" }))
              )
                return;
              if (!(await tryOpenExternalUrl(url, "provider-auth")))
                setError(gt`Could not open the sign-in page.`);
            })().catch(() => setError(gt`Could not open the sign-in page.`));
          }}
        />
      ) : null}
    </View>
  );
}

function ProviderAccountSummary({
  name,
  status,
  email,
}: {
  readonly name: string;
  readonly status: string | null | undefined;
  readonly email: string | undefined;
}) {
  const gt = useGT();
  const [revealed, setRevealed] = useState(false);
  const content = (
    <>
      <Text textRole="body" className="text-foreground" numberOfLines={1}>
        {name}
      </Text>
      <Text accessibilityLiveRegion="polite" textRole="footnote" className="text-foreground-muted">
        {email ? `${status} · ${revealed ? email : "••••••@••••••"}` : status}
      </Text>
    </>
  );
  if (!email) {
    return (
      <View
        accessible
        accessibilityLabel={[name, status].filter(Boolean).join(", ")}
        className="min-w-0 shrink grow gap-0.5"
      >
        {content}
      </View>
    );
  }
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={[name, status, revealed ? email : null].filter(Boolean).join(", ")}
      accessibilityHint={revealed ? gt`Hides the account email` : gt`Reveals the account email`}
      onPress={() => setRevealed((value) => !value)}
      className="min-w-0 shrink grow gap-0.5"
    >
      {content}
    </Pressable>
  );
}

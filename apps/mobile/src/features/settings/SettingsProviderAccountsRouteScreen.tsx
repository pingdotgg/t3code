import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  freeModelsUnavailable,
  freeStartProvider,
  HOST_PREREQUISITE_NAMES,
  isProviderReadyForPrompt,
} from "@t3tools/client-runtime/state/first-agent";
import { T, useGT, Var } from "gt-react-native";
import * as Clipboard from "expo-clipboard";
import * as Dialog from "../../components/ui/Dialog";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthProvidersManageScope,
  isManagedDriverAllowed,
  type ProviderAuthResponse,
  type ProviderInstanceConfig,
  type ServerProvider,
} from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import { useRef, useState } from "react";
import { Pressable, ScrollView, TextInput, useWindowDimensions, View } from "react-native";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { m } from "../../i18n/messages";

import type { MenuAction } from "@react-native-menu/menu";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import { ControlPill } from "../../components/ui/ControlPill";
import { Menu } from "../../components/ui/Menu";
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
import { AddClaudeAccount, ClaudeAccount } from "./ClaudeAccounts";
import { CLAUDE_DRIVER } from "./claude-accounts";
import { useSettingsEnvironmentFilter, type SettingsTarget } from "./settings-environment-filter";

const IN_APP_ENABLEABLE_DRIVERS = new Set(["opencode", "codex", "antigravity", "cursor"]);
const INITIAL_OTHER_METHODS_VISIBLE = 4;
const MOBILE_RETURN_URL = "t3code://app/settings/providers";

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
      <FirstAgentNotice environment={environment} providers={providers} />
      {accounts.map((provider, index) => (
        <ProviderAccount
          key={provider.instanceId}
          environment={environment}
          provider={provider}
          divider={index > 0}
        />
      ))}
      {accounts.length === 0 ? (
        <Text className="p-4 text-foreground-muted">
          <T>No providers with in-app setup are available on this environment.</T>
        </Text>
      ) : null}
      {claudeAccounts.map((provider) => (
        <ClaudeAccount key={provider.instanceId} environment={environment} provider={provider} />
      ))}
      {canAddClaude ? <AddClaudeAccount environment={environment} /> : null}
    </>
  );
}

/**
 * While no agent on the computer is ready: start free on OpenCode or sign in below, and which
 * tools the computer is missing. Tools are installed on the computer, not from here.
 */
function FirstAgentNotice({
  environment,
  providers,
}: {
  readonly environment: SettingsTarget;
  readonly providers: ReadonlyArray<ServerProvider>;
}) {
  const gt = useGT();
  const environmentId = environment.environmentId;
  const options = { reportFailure: false, reportDefect: false };
  const mutateProviderInstance = useAtomCommand(serverEnvironment.mutateProviderInstance, options);
  const startInstall = useAtomCommand(serverEnvironment.startProviderInstall, options);
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, options);
  const prerequisites = useEnvironmentQuery(
    serverEnvironment.hostPrerequisites({ environmentId, input: {} }),
  );
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const noAgentReady = !providers.some(isProviderReadyForPrompt);
  const free = noAgentReady ? freeStartProvider(providers) : null;
  const missing = prerequisites.data?.missing ?? [];
  if (!noAgentReady && missing.length === 0) return null;

  // Turns OpenCode on and installs it with the same calls as its row; its free models need no sign-in.
  async function startFree(provider: ServerProvider) {
    setPending(true);
    setError(null);
    const instanceId = provider.instanceId;
    const results: AtomCommandResult<unknown, unknown>[] = [];
    if (!provider.enabled) {
      results.push(
        await mutateProviderInstance({
          environmentId,
          input: {
            patch: {},
            providerInstanceMutation: {
              operation: "upsert",
              instanceId,
              instance: enabledProviderInstance(
                provider,
                environment.serverConfig.settings.providerInstances[instanceId],
              ),
            },
          },
        }),
      );
    }
    if (!provider.installed && !results.some((result) => result._tag === "Failure")) {
      results.push(await startInstall({ environmentId, input: { instanceId } }));
    }
    setPending(false);
    const failed = results.find((result) => result._tag === "Failure");
    if (failed && !isAtomCommandInterrupted(failed)) {
      const failure = squashAtomCommandFailure(failed);
      setError(
        failure instanceof Error
          ? (errorDisplayMessage(failure, m) ?? failure.message)
          : gt`Could not start OpenCode.`,
      );
      return;
    }
    void refreshProviders({ environmentId, input: { instanceId } });
  }

  return (
    <View className="gap-3 border-b border-border-subtle p-4">
      {noAgentReady ? (
        <View className="gap-1">
          <Text className="text-base text-foreground">
            <T>No agent is ready yet</T>
          </Text>
          <Text className="text-sm text-foreground-muted">
            {free === null ? (
              <T>Sign in to an agent below.</T>
            ) : freeModelsUnavailable(free) ? (
              <T>OpenCode has no free models right now. Sign in to an agent below instead.</T>
            ) : (
              <T>
                Start free on OpenCode's free models, which OpenCode provides with rate limits. No
                account needed. Or sign in to an agent below.
              </T>
            )}
          </Text>
        </View>
      ) : null}
      {free !== null && !freeModelsUnavailable(free) ? (
        <View className="flex-row">
          <ControlPill
            variant="primary"
            label={pending ? gt`Starting…` : gt`Start free`}
            disabled={pending}
            onPress={() => void startFree(free)}
          />
        </View>
      ) : null}
      {missing.length > 0 ? (
        <Text className="text-sm text-foreground-muted">
          {gt`${{ computer: environment.label }} needs ${{ tools: missing.map((item) => HOST_PREREQUISITE_NAMES[item.kind]).join(", ") }}. Install it from the Welcome page on that computer.`}
        </Text>
      ) : null}
      {error ? (
        <Text accessibilityRole="alert" className="text-sm text-danger-foreground">
          {error}
        </Text>
      ) : null}
    </View>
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
    provider.setup?.canAuthenticate ||
    provider.setup?.canInstall ||
    (provider.driver === "acpRegistry" && provider.installed) ||
    (!provider.enabled && IN_APP_ENABLEABLE_DRIVERS.has(provider.driver)),
  );
}

function enabledProviderInstance(
  provider: ServerProvider,
  existing: ProviderInstanceConfig | undefined,
): ProviderInstanceConfig {
  const baseConfig =
    existing?.config !== null && typeof existing?.config === "object" ? existing.config : {};
  const codexSetupPatch =
    provider.driver === "codex" && !("setupMode" in baseConfig) ? { setupMode: "managed" } : {};
  return {
    ...(existing ?? { driver: provider.driver }),
    enabled: true,
    config: {
      ...baseConfig,
      ...codexSetupPatch,
      enabled: true,
    },
  };
}

function ProviderAccount({
  environment,
  provider,
  divider,
}: {
  readonly environment: SettingsTarget;
  readonly provider: ServerProvider;
  readonly divider: boolean;
}) {
  const gt = useGT();
  const environmentId = environment.environmentId;
  const instanceId = provider.instanceId;
  const target = { environmentId, input: { instanceId } };
  const auth = useEnvironmentQuery(
    provider.enabled && provider.setup?.canAuthenticate !== false
      ? serverEnvironment.providerAuthState(target)
      : null,
  );
  const install = useEnvironmentQuery(
    provider.enabled && provider.setup?.canInstall
      ? serverEnvironment.providerInstallState(target)
      : null,
  );
  const options = { reportFailure: false, reportDefect: false };
  const start = useAtomCommand(serverEnvironment.startProviderAuth, options);
  const respond = useAtomCommand(serverEnvironment.respondProviderAuth, options);
  const complete = useAtomCommand(serverEnvironment.completeProviderAuth, options);
  const cancel = useAtomCommand(serverEnvironment.cancelProviderAuth, options);
  const logout = useAtomCommand(serverEnvironment.logoutProviderAuth, options);
  const removeMethod = useAtomCommand(serverEnvironment.removeProviderAuthMethod, options);
  const startInstall = useAtomCommand(serverEnvironment.startProviderInstall, options);
  const cancelInstall = useAtomCommand(serverEnvironment.cancelProviderInstall, options);
  const mutateProviderInstance = useAtomCommand(serverEnvironment.mutateProviderInstance, options);
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, options);
  const canRemoveMethod = useAtomValue(
    serverEnvironment.removeProviderAuthMethod.permissionAtom(environmentId),
  );
  // Matches ListRowLayout: large text stacks the action below instead of squeezing the status.
  const stacked = useWindowDimensions().fontScale >= 1.5;
  const [pending, setPending] = useState(false);
  const pendingRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [copiedCodeId, setCopiedCodeId] = useState<string | null>(null);
  const [draft, setDraft] = useState({ id: "", values: {} as Record<string, string> });
  const state = auth.data;
  const installState = install.data;
  const interaction = state?.interaction;
  const draftId = `${state?.flowId ?? ""}:${interaction?.id ?? ""}`;
  const values = draft.id === draftId ? draft.values : {};
  const active =
    state?.phase === "starting" || state?.phase === "waiting" || state?.phase === "verifying";
  const installActive =
    installState?.phase === "downloading" ||
    installState?.phase === "extracting" ||
    installState?.phase === "verifying";
  const isFreeOnly = provider.driver === "opencode" && provider.auth.type === "opencode-free";
  const signedIn =
    (!isFreeOnly && provider.auth.status === "authenticated") ||
    (provider.auth.status === "unknown" && state?.phase === "succeeded");
  const isDiscovering =
    provider.driver === "acpRegistry" &&
    !active &&
    !signedIn &&
    !auth.error &&
    state?.methods === undefined;
  const needsExternalSetup =
    provider.enabled &&
    provider.installed &&
    !active &&
    !signedIn &&
    !isFreeOnly &&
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

  function field(name: string, label: string, secret: boolean) {
    return (
      <TextInput
        accessibilityLabel={label}
        className="rounded-lg border border-border-subtle px-3 py-2 text-base text-foreground"
        placeholderTextColorClassName="accent-foreground-muted"
        placeholder={label}
        secureTextEntry={secret}
        autoCapitalize="none"
        autoCorrect={false}
        editable={!disabled}
        maxLength={secret && interaction?.type === "terminal" ? 4_095 : 16_384}
        value={values[name] ?? ""}
        onChangeText={(value) => setDraft({ id: draftId, values: { ...values, [name]: value } })}
      />
    );
  }

  const name = provider.displayName ?? provider.driver;
  const email = signedIn && !active && provider.enabled ? provider.auth.email?.trim() : undefined;
  const methods = state?.methods ?? [];
  const primaryMethod = methods[0] ?? null;
  const otherMethods = methods.slice(1);
  const canSignIn =
    !active &&
    !installActive &&
    !needsExternalSetup &&
    provider.setup?.canAuthenticate !== false &&
    provider.enabled &&
    provider.installed;
  const signInDisabled = disabled || state === null;
  const canSignOut =
    !active &&
    signedIn &&
    !isFreeOnly &&
    (provider.auth.canLogout ?? provider.setup?.canAuthenticate);
  const showCallback =
    Boolean(url) && (interaction?.type === "browser" ? interaction.acceptsCallback : !interaction);
  const usesCredentials =
    provider.driver === "antigravity" &&
    (provider.auth.type === "gemini-api-key" || provider.auth.type === "agent-platform");
  const installStatusText =
    installState?.phase === "downloading"
      ? installState.totalBytes !== null && installState.totalBytes > 0
        ? gt`Downloading ${{ downloaded: (installState.downloadedBytes / 1_000_000).toFixed(1) }} of ${{ total: (installState.totalBytes / 1_000_000).toFixed(1) }} MB…`
        : gt`Downloading ${{ downloaded: (installState.downloadedBytes / 1_000_000).toFixed(1) }} MB…`
      : installState?.phase === "extracting"
        ? gt`Extracting ${{ provider: name }}…`
        : installState?.phase === "verifying"
          ? gt`Checking ${{ provider: name }}…`
          : null;
  const status = installActive
    ? (installStatusText ?? installState?.message)
    : active || state?.phase === "failed" || state?.phase === "cancelled"
      ? state.message?.trim() ||
        (interaction?.type === "deviceCode"
          ? gt`Enter the code below in your browser`
          : interaction?.type === "credentials"
            ? url
              ? gt`Open the sign-in page, then paste your code below`
              : gt`Enter your credentials below`
            : gt`Finish signing in in your browser`)
      : !provider.enabled
        ? provider.driver === "opencode"
          ? gt`Turned off · Free models & Zen/Go`
          : gt`Turned off`
        : signedIn
          ? provider.auth.label?.trim()
            ? gt`Signed in · ${{ label: provider.auth.label.trim() }}`
            : gt`Signed in`
          : isFreeOnly
            ? gt`Free models ready · Sign in for Zen & Go`
            : isDiscovering
              ? gt`Discovering sign-in methods…`
              : !provider.installed
                ? installState?.phase === "failed" && installState.message?.trim()
                  ? installState.message.trim()
                  : gt`Not installed`
                : needsExternalSetup
                  ? gt`No in-app sign-in advertised. Follow the provider's docs to finish setup.`
                  : usesCredentials
                    ? gt`Connect to load models`
                    : primaryMethod && methods.length > 1
                      ? gt`Not signed in · ${{ method: primaryMethod.name }}`
                      : gt`Not signed in`;

  const methodActions: MenuAction[] = methods.map((method) => ({
    id: `method:${method.id}`,
    title: method.name,
  }));
  const overflowMethods = otherMethods.slice(INITIAL_OTHER_METHODS_VISIBLE);
  const overflowMethodActions: MenuAction[] = overflowMethods.map((method) => ({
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

  function enableProvider() {
    const existing = environment.serverConfig.settings.providerInstances[instanceId];
    void run(() =>
      mutateProviderInstance({
        environmentId,
        input: {
          patch: {},
          providerInstanceMutation: {
            operation: "upsert",
            instanceId,
            instance: enabledProviderInstance(provider, existing),
          },
        },
      }),
    ).then((saved) => {
      if (saved) {
        void refreshProviders({ environmentId, input: { instanceId } });
      }
    });
  }

  function startSignIn(methodId?: string) {
    void run(() =>
      start({
        environmentId,
        input: {
          instanceId,
          returnUrl: MOBILE_RETURN_URL,
          ...(methodId ? { methodId } : {}),
        },
      }),
    );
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
    if (id === "signOut") signOut();
    else if (id.startsWith("remove:")) {
      if (disabled || active || !canRemoveMethod) return;
      const methodId = id.slice("remove:".length);
      if (!removableMethods.some((method) => method.id === methodId)) return;
      void run(() => removeMethod({ environmentId, input: { instanceId, methodId } }));
      // iOS keeps a disabled submenu's children selectable, so sign-in guards here too.
    } else if (signInDisabled) return;
    else if (id.startsWith("method:")) startSignIn(id.slice("method:".length));
    else if (id === "change") startSignIn(primaryMethod?.id);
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

  const showOtherMethods =
    canSignIn &&
    (!signedIn || provider.driver === "opencode") &&
    otherMethods.length > 0 &&
    !signInDisabled;
  const visibleOtherMethods = otherMethods.slice(0, INITIAL_OTHER_METHODS_VISIBLE);
  const codeCopied = copiedCodeId !== null && copiedCodeId === draftId;

  const trailing = pending ? (
    <View className="h-11 w-11 items-center justify-center">
      <AppActivityIndicator colorClassName="accent-icon" />
    </View>
  ) : !provider.enabled ? (
    <ControlPill
      variant="primary"
      label={gt`Turn on`}
      accessibilityLabel={gt`Turn on ${{ provider: name }}`}
      onPress={enableProvider}
    />
  ) : installActive && installState?.operationId ? (
    <ControlPill
      variant="pill"
      label={gt`Cancel`}
      accessibilityLabel={gt`Cancel ${{ provider: name }} installation`}
      onPress={() => {
        void run(() =>
          cancelInstall({
            environmentId,
            input: { instanceId, operationId: installState.operationId! },
          }),
        );
      }}
    />
  ) : !provider.installed && provider.setup?.canInstall ? (
    <ControlPill
      variant="primary"
      label={gt`Install`}
      accessibilityLabel={gt`Install ${{ provider: name }}`}
      onPress={() => {
        void run(() => startInstall(target));
      }}
    />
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
  ) : active && state?.flowId ? (
    <ControlPill
      variant="pill"
      label={gt`Cancel`}
      accessibilityLabel={gt`Cancel ${{ provider: name }} sign-in`}
      disabled={disabled}
      onPress={() => {
        void run(() => cancel({ environmentId, input: { instanceId, flowId: state.flowId! } }));
      }}
    />
  ) : signedIn && !active && accountActions.length > 0 ? (
    <Menu
      accessible
      accessibilityRole="button"
      accessibilityLabel={gt`${{ provider: name }} account options`}
      title={name}
      actions={accountActions}
      onPressAction={({ nativeEvent }) => onMenuAction(nativeEvent.event)}
    >
      <ControlPill icon="ellipsis" accessibilityLabel={gt`${{ provider: name }} account options`} />
    </Menu>
  ) : canSignIn && !signedIn ? (
    <View className="flex-row items-center gap-2">
      <ControlPill
        variant="primary"
        label={usesCredentials ? gt`Connect` : gt`Sign in`}
        accessibilityLabel={
          usesCredentials
            ? gt`Connect to ${{ provider: name }}`
            : primaryMethod && methods.length > 1
              ? /^sign in\b/i.test(primaryMethod.name)
                ? primaryMethod.name
                : gt`Sign in with ${{ method: primaryMethod.name }}`
              : gt`Sign in to ${{ provider: name }}`
        }
        disabled={signInDisabled}
        onPress={() => startSignIn(primaryMethod?.id)}
      />
      {removeActions.length > 0 ? (
        <Menu
          accessible
          accessibilityRole="button"
          accessibilityLabel={gt`${{ provider: name }} account options`}
          title={name}
          actions={removeActions}
          onPressAction={({ nativeEvent }) => onMenuAction(nativeEvent.event)}
        >
          <ControlPill
            icon="ellipsis"
            accessibilityLabel={gt`${{ provider: name }} account options`}
          />
        </Menu>
      ) : null}
    </View>
  ) : !signedIn && !active && removeActions.length > 0 ? (
    <Menu
      accessible
      accessibilityRole="button"
      accessibilityLabel={gt`${{ provider: name }} account options`}
      title={name}
      actions={removeActions}
      onPressAction={({ nativeEvent }) => onMenuAction(nativeEvent.event)}
    >
      <ControlPill icon="ellipsis" accessibilityLabel={gt`${{ provider: name }} account options`} />
    </Menu>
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
        <ProviderAccountSummary key={email} name={name} status={status} email={email} />
        {trailing}
      </View>
      {interaction?.type === "deviceCode" ||
      interaction?.type === "terminal" ||
      interaction?.type === "credentials" ||
      showCallback ||
      error ||
      auth.error ||
      install.error ? (
        <View className="gap-2 px-4 pb-3">
          {interaction?.type === "deviceCode" ? (
            <View className="gap-2">
              <Text selectable className="font-mono text-base font-semibold text-foreground">
                <T>
                  Code: <Var>{interaction.userCode}</Var>
                </T>
              </Text>
              <SettingsActionRow
                icon="doc.on.doc"
                label={codeCopied ? gt`Copied code` : gt`Copy code`}
                description={interaction.userCode}
                onPress={() => {
                  void Clipboard.setStringAsync(interaction.userCode).then(
                    () => setCopiedCodeId(draftId),
                    () => setError(gt`Could not copy the sign-in code.`),
                  );
                }}
              />
            </View>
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
              {field("callback", gt`Final localhost URL`, false)}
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
          {error || auth.error || install.error ? (
            <Text accessibilityRole="alert" className="text-danger-foreground">
              {error ?? auth.error ?? install.error}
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
      {showOtherMethods ? (
        <View className="border-t border-border-subtle pt-2">
          <Text textRole="footnote" className="px-4 pb-1 text-foreground-muted">
            <T>Other sign-in methods</T>
          </Text>
          {visibleOtherMethods.map((method) => (
            <SettingsActionRow
              key={method.id}
              icon={method.type === "credentials" ? "person.crop.circle" : "globe"}
              label={method.name}
              description={method.description ?? undefined}
              disabled={signInDisabled}
              onPress={() => startSignIn(method.id)}
            />
          ))}
          {overflowMethods.length > 0 ? (
            <Menu
              accessible
              accessibilityRole="button"
              accessibilityLabel={gt`More sign-in methods for ${{ provider: name }}`}
              title={gt`Other sign-in methods`}
              actions={overflowMethodActions}
              onPressAction={({ nativeEvent }) => onMenuAction(nativeEvent.event)}
            >
              <SettingsActionRow
                icon="ellipsis"
                label={gt`More sign-in methods (${{ count: overflowMethods.length }})`}
                disabled={signInDisabled}
                onPress={() => undefined}
              />
            </Menu>
          ) : null}
        </View>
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

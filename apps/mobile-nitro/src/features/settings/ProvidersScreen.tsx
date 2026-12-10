import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  freeModelsUnavailable,
  freeStartProvider,
  HOST_PREREQUISITE_NAMES,
  isProviderReadyForPrompt,
} from "@t3tools/client-runtime/state/first-agent";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthProvidersManageScope,
  isManagedDriverAllowed,
  type ProviderAuthResponse,
  type ProviderAuthState,
  type ProviderInstallState,
  type ProviderInstanceConfig,
  type ServerProvider,
} from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { msg } from "gt-i18n";
import { useRef, useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";

import { environmentPresentations } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { OpenLink } from "../../ui/OpenLink.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { copyText, promptSecrets, showAlert } from "../../ui/uikit.ts";
import { AddClaudeAccount, ClaudeAccount } from "./ClaudeAccounts.tsx";
import { CLAUDE_DRIVER } from "./claudeAccounts.ts";
import { ActionRow, FieldRow, Note, SettingsPage, TextBlock } from "./controls.tsx";
import { type SettingsTarget, settingsTargetsAtom } from "./EnvironmentPicker.tsx";

const IN_APP_ENABLEABLE_DRIVERS = new Set(["opencode", "codex", "antigravity", "cursor"]);
const INITIAL_OTHER_METHODS_VISIBLE = 4;

const NO_AUTH_STATE_ATOM = Atom.make(AsyncResult.initial<ProviderAuthState>()).pipe(
  Atom.withLabel("nitro:provider-auth-state:none"),
);
const NO_INSTALL_STATE_ATOM = Atom.make(AsyncResult.initial<ProviderInstallState>()).pipe(
  Atom.withLabel("nitro:provider-install-state:none"),
);

export function ProvidersScreen() {
  const m = useMessages();
  const targets = useAtomValue(settingsTargetsAtom);
  const providersByEnvironment = useAtomValue(environmentPresentations.providersByEnvironmentAtom);
  return (
    <SettingsPage>
      {targets.length === 0 ? <Note>{m(msg("Select a connected environment."))}</Note> : null}
      {targets.map((target) => (
        <EnvironmentProviders
          key={target.environmentId}
          target={target}
          providers={(providersByEnvironment.get(target.environmentId) ?? []).filter((provider) =>
            isManagedDriverAllowed(target.serverConfig.managedPolicy, provider.driver),
          )}
        />
      ))}
    </SettingsPage>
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

function EnvironmentProviders(props: {
  readonly target: SettingsTarget;
  readonly providers: ReadonlyArray<ServerProvider>;
}) {
  const m = useMessages();
  const canManage = useEnvironmentScope(props.target.environmentId, AuthProvidersManageScope);
  const accounts = props.providers.filter(canManageProvider);
  // Claude on an older server has no in-app sign-in; each account is its own instance on a signed-in config folder.
  const claudeAccounts = props.providers.filter(
    (provider) => provider.driver === CLAUDE_DRIVER && !canManageProvider(provider),
  );
  const canAddClaude = isManagedDriverAllowed(
    props.target.serverConfig.managedPolicy,
    CLAUDE_DRIVER,
  );
  if (!canManage) {
    return (
      <GroupedSection title={props.target.label}>
        <TextBlock
          title={m(msg("Limited permissions"))}
          lines={[
            m(
              msg`This session can view ${{ environment: props.target.label }}'s providers but can't change their settings.`,
            ),
          ]}
        />
      </GroupedSection>
    );
  }
  return (
    <GroupedSection title={props.target.label}>
      <FirstAgentNotice target={props.target} providers={props.providers} />
      {accounts.map((provider) => (
        <ProviderAccount key={provider.instanceId} environment={props.target} provider={provider} />
      ))}
      {accounts.length === 0 ? (
        <TextBlock
          lines={[m(msg("Configure a provider with in-app sign-in in web or desktop Settings."))]}
        />
      ) : null}
      {claudeAccounts.map((provider) => (
        <ClaudeAccount key={provider.instanceId} environment={props.target} provider={provider} />
      ))}
      {canAddClaude ? <AddClaudeAccount key="add-claude" environment={props.target} /> : null}
    </GroupedSection>
  );
}

/**
 * While no agent on the computer is ready: start free on OpenCode or sign in below, and which
 * tools the computer is missing. Tools are installed on the computer, not from here.
 */
function FirstAgentNotice(props: {
  readonly target: SettingsTarget;
  readonly providers: ReadonlyArray<ServerProvider>;
}) {
  const m = useMessages();
  const { target, providers } = props;
  const environmentId = target.environmentId;
  const prerequisites = useAtomValue(
    serverEnvironment.hostPrerequisites({ environmentId, input: {} }),
  );
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const noAgentReady = !providers.some(isProviderReadyForPrompt);
  const free = noAgentReady ? freeStartProvider(providers) : null;
  const missing = AsyncResult.getOrElse(prerequisites, () => null)?.missing ?? [];
  if (!noAgentReady && missing.length === 0) return null;

  // Turns OpenCode on and installs it with the same calls as its row; its free models need no sign-in.
  const startFree = async (provider: ServerProvider) => {
    const commandOptions = { reportFailure: false, reportDefect: false };
    const instanceId = provider.instanceId;
    setPending(true);
    setError(null);
    const results: AtomCommandResult<unknown, unknown>[] = [];
    if (!provider.enabled) {
      results.push(
        await runAtomCommand(
          appAtomRegistry,
          serverEnvironment.mutateProviderInstance,
          {
            environmentId,
            input: {
              patch: {},
              providerInstanceMutation: {
                operation: "upsert",
                instanceId,
                instance: enabledProviderInstance(
                  provider,
                  target.serverConfig.settings.providerInstances[instanceId],
                ),
              },
            },
          },
          commandOptions,
        ),
      );
    }
    if (!provider.installed && !results.some((result) => result._tag === "Failure")) {
      results.push(
        await runAtomCommand(
          appAtomRegistry,
          serverEnvironment.startProviderInstall,
          { environmentId, input: { instanceId } },
          commandOptions,
        ),
      );
    }
    setPending(false);
    const failed = results.find((result) => result._tag === "Failure");
    if (failed && !isAtomCommandInterrupted(failed)) {
      const failure = squashAtomCommandFailure(failed);
      setError(
        failure instanceof Error
          ? (errorDisplayMessage(failure, m) ?? failure.message)
          : m(msg("Could not start OpenCode.")),
      );
      return;
    }
    void runAtomCommand(
      appAtomRegistry,
      serverEnvironment.refreshProviders,
      { environmentId, input: { instanceId } },
      commandOptions,
    );
  };

  const offerFree = free !== null && !freeModelsUnavailable(free);
  return (
    <>
      {noAgentReady ? (
        <TextBlock
          title={m(msg("No agent is ready yet"))}
          lines={[
            free === null
              ? m(msg("Sign in to an agent below."))
              : offerFree
                ? m(
                    msg(
                      "Start free on OpenCode's free models, which OpenCode provides with rate limits. No account needed. Or sign in to an agent below.",
                    ),
                  )
                : m(
                    msg(
                      "OpenCode has no free models right now. Sign in to an agent below instead.",
                    ),
                  ),
          ]}
        />
      ) : null}
      {offerFree ? (
        <ActionRow
          icon="sparkles"
          title={m(msg("Start free"))}
          busyTitle={m(msg("Starting…"))}
          busy={pending}
          onPress={() => void startFree(free)}
        />
      ) : null}
      {missing.length > 0 ? (
        <TextBlock
          lines={[
            m(
              msg`${{ computer: target.label }} needs ${{ tools: missing.map((item) => HOST_PREREQUISITE_NAMES[item.kind]).join(", ") }}. Install it from the Welcome page on that computer.`,
            ),
          ]}
        />
      ) : null}
      {error === null ? null : <TextBlock tone="danger" lines={[error]} />}
    </>
  );
}

function ProviderAccount(props: {
  readonly environment: SettingsTarget;
  readonly provider: ServerProvider;
}) {
  const { environment, provider } = props;
  const environmentId = environment.environmentId;
  const m = useMessages();
  const theme = useTheme();
  const instanceId = provider.instanceId;
  const target = { environmentId, input: { instanceId } };
  const shouldSubscribeAuth = provider.enabled && provider.setup?.canAuthenticate !== false;
  const shouldSubscribeInstall = provider.enabled && Boolean(provider.setup?.canInstall);
  const authResult = useAtomValue(
    shouldSubscribeAuth ? serverEnvironment.providerAuthState(target) : NO_AUTH_STATE_ATOM,
  );
  const installResult = useAtomValue(
    shouldSubscribeInstall ? serverEnvironment.providerInstallState(target) : NO_INSTALL_STATE_ATOM,
  );
  const state = shouldSubscribeAuth ? AsyncResult.getOrElse(authResult, () => null) : null;
  const installState = shouldSubscribeInstall
    ? AsyncResult.getOrElse(installResult, () => null)
    : null;
  const authError =
    shouldSubscribeAuth && authResult._tag === "Failure"
      ? m(msg("Could not read the sign-in state."))
      : null;
  const installError =
    shouldSubscribeInstall && installResult._tag === "Failure"
      ? m(msg("Could not read the installation state."))
      : null;
  const [pending, setPending] = useState(false);
  const pendingRef = useRef(false);
  const [prompting, setPrompting] = useState(false);
  const promptingRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  const [consented, setConsented] = useState<string | null>(null);
  const [copiedCodeId, setCopiedCodeId] = useState<string | null>(null);
  const [showAllMethods, setShowAllMethods] = useState(false);
  const [values, setValues] = useState<{
    readonly id: string;
    readonly fields: Record<string, string>;
  }>({ id: "", fields: {} });
  const interaction = state?.interaction;
  const draftId = `${state?.flowId ?? ""}:${interaction?.id ?? ""}`;
  const fields = values.id === draftId ? values.fields : {};
  const setField = (name: string, value: string) =>
    setValues({ id: draftId, fields: { ...fields, [name]: value } });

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
  const discovering =
    provider.driver === "acpRegistry" &&
    !active &&
    !signedIn &&
    authError === null &&
    state?.methods === undefined;
  const needsExternalSetup =
    provider.enabled &&
    provider.installed &&
    !active &&
    !signedIn &&
    !isFreeOnly &&
    (provider.setup?.canAuthenticate === false ||
      (provider.driver === "acpRegistry" && state?.methods?.length === 0));
  const canSignIn =
    !active &&
    !installActive &&
    !needsExternalSetup &&
    provider.setup?.canAuthenticate !== false &&
    provider.enabled &&
    provider.installed;
  const canSignOut =
    !active &&
    signedIn &&
    !isFreeOnly &&
    (provider.auth.canLogout ?? provider.setup?.canAuthenticate) === true;
  const disabled = pending || prompting || authError !== null || discovering || state === null;
  const url: string | null =
    (interaction?.type === "browser" || interaction?.type === "deviceCode"
      ? interaction.url
      : state?.authorizationUrl) ?? null;
  const needsConsent =
    interaction?.type === "browser" && interaction.requiresConsent && consented !== interaction.id;
  const showCallback =
    url !== null &&
    (interaction?.type === "browser" ? interaction.acceptsCallback === true : !interaction);
  const copiedCode = copiedCodeId !== null && copiedCodeId === draftId;
  const commandOptions = { reportFailure: false, reportDefect: false };

  const run = async (command: () => Promise<AtomCommandResult<unknown, unknown>>) => {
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
          : m(msg("Could not update provider sign-in.")),
      );
    }
    return false;
  };
  const send = (response: ProviderAuthResponse) => {
    const flowId = state?.flowId;
    if (!flowId || !interaction) return Promise.resolve(false);
    return run(() =>
      runAtomCommand(
        appAtomRegistry,
        serverEnvironment.respondProviderAuth,
        {
          environmentId,
          input: { instanceId, flowId, interactionId: interaction.id, response },
        },
        commandOptions,
      ),
    );
  };
  const start = (methodId?: string) =>
    void run(() =>
      runAtomCommand(
        appAtomRegistry,
        serverEnvironment.startProviderAuth,
        methodId === undefined ? target : { environmentId, input: { instanceId, methodId } },
        commandOptions,
      ),
    );
  const enableProvider = () => {
    const existing = environment.serverConfig.settings.providerInstances[instanceId];
    void run(() =>
      runAtomCommand(
        appAtomRegistry,
        serverEnvironment.mutateProviderInstance,
        {
          environmentId,
          input: {
            patch: {},
            providerInstanceMutation: {
              operation: "upsert",
              instanceId,
              instance: enabledProviderInstance(provider, existing),
            },
          },
        },
        commandOptions,
      ),
    ).then((saved) => {
      if (saved) {
        void runAtomCommand(
          appAtomRegistry,
          serverEnvironment.refreshProviders,
          { environmentId, input: { instanceId } },
          commandOptions,
        );
      }
    });
  };

  const name = provider.displayName ?? provider.driver;
  const email = signedIn && !active && provider.enabled ? provider.auth.email?.trim() : undefined;
  const methods = state?.methods ?? [];
  const primaryMethod = methods[0] ?? null;
  const otherMethods = methods.slice(1);
  const showOtherMethods = canSignIn && otherMethods.length > 0;
  const visibleOtherMethods = showAllMethods
    ? otherMethods
    : otherMethods.slice(0, INITIAL_OTHER_METHODS_VISIBLE);

  const installStatusText =
    installState?.phase === "downloading"
      ? installState.totalBytes !== null && installState.totalBytes > 0
        ? m(
            msg`Downloading ${{ downloaded: (installState.downloadedBytes / 1_000_000).toFixed(1) }} of ${{ total: (installState.totalBytes / 1_000_000).toFixed(1) }} MB…`,
          )
        : m(
            msg`Downloading ${{ downloaded: (installState.downloadedBytes / 1_000_000).toFixed(1) }} MB…`,
          )
      : installState?.phase === "extracting"
        ? m(msg`Extracting ${{ provider: name }}…`)
        : installState?.phase === "verifying"
          ? m(msg`Checking ${{ provider: name }}…`)
          : null;

  const status = installActive
    ? (installStatusText ?? installState?.message)
    : active || state?.phase === "failed" || state?.phase === "cancelled"
      ? state.message?.trim() ||
        (interaction?.type === "deviceCode"
          ? m(msg("Enter the code below in your browser"))
          : interaction?.type === "credentials"
            ? url !== null
              ? m(msg("Open the sign-in page, then paste your code below"))
              : m(msg("Enter your credentials below"))
            : m(msg("Finish signing in in your browser")))
      : !provider.enabled
        ? provider.driver === "opencode"
          ? m(msg("Turned off · Free models & Zen/Go"))
          : m(msg("Turned off"))
        : signedIn
          ? provider.auth.label?.trim()
            ? m(msg`Signed in · ${{ label: provider.auth.label.trim() }}`)
            : m(msg("Signed in"))
          : isFreeOnly
            ? m(msg("Free models ready · Sign in for Zen & Go"))
            : discovering
              ? m(msg("Discovering sign-in methods…"))
              : !provider.installed
                ? installState?.phase === "failed" && installState.message?.trim()
                  ? installState.message.trim()
                  : m(msg("Not installed"))
                : needsExternalSetup
                  ? m(
                      msg(
                        "No in-app sign-in advertised. Follow the provider's docs to finish setup.",
                      ),
                    )
                  : m(msg("Not signed in"));

  const credentialFields = interaction?.type === "credentials" ? interaction.fields : [];
  const visibleCredentialFields = credentialFields.filter((entry) => !entry.secret);
  const secretCredentialFields = credentialFields.filter((entry) => entry.secret);
  const submitCredentials = async () => {
    if (secretCredentialFields.length === 0) {
      const sent = await send({ type: "credentials", values: fields });
      if (sent) setValues({ id: "", fields: {} });
      return;
    }
    if (promptingRef.current || pendingRef.current) return;
    promptingRef.current = true;
    setPrompting(true);
    let entered: ReadonlyArray<string> | undefined;
    try {
      entered = await promptSecrets({
        title: name,
        message: state?.message?.trim() ?? "",
        fields: secretCredentialFields.map((entry) => ({
          label: entry.label,
          placeholder: entry.label,
          secure: entry.secret,
        })),
        confirmText: m(msg("Connect")),
      });
    } catch {
      setError(m(msg("Could not update provider sign-in.")));
      return;
    } finally {
      promptingRef.current = false;
      setPrompting(false);
    }
    if (entered === undefined) return;
    const secretValues = Object.fromEntries(
      secretCredentialFields.map((entry, index) => [entry.name, entered[index] ?? ""]),
    );
    const sent = await send({
      type: "credentials",
      values: { ...fields, ...secretValues },
    });
    if (sent) setValues({ id: "", fields: {} });
  };

  const signOut = async () => {
    const choice = await showAlert(
      m(msg("Sign out?")),
      m(
        msg`Running threads sharing this sign-in on ${{ environment: environment.label }} will stop. Thread history is kept.`,
      ),
      [
        { title: m(msg("Cancel")), style: "cancel" },
        { title: m(msg("Sign out")), style: "destructive" },
      ],
    );
    if (choice !== 1) return;
    void run(() =>
      runAtomCommand(appAtomRegistry, serverEnvironment.logoutProviderAuth, target, commandOptions),
    );
  };

  return (
    <View>
      <ProviderAccountSummary key={email} name={name} status={status} email={email} />
      {!provider.enabled ? (
        <ActionRow
          icon="checkmark.circle"
          title={m(msg("Turn on"))}
          busy={pending}
          disabled={pending}
          onPress={enableProvider}
        />
      ) : installActive && installState?.operationId ? (
        <ActionRow
          icon="xmark.circle"
          title={m(msg`Cancel ${{ provider: name }} installation`)}
          disabled={pending}
          onPress={() => {
            const operationId = installState.operationId;
            if (!operationId) return;
            void run(() =>
              runAtomCommand(
                appAtomRegistry,
                serverEnvironment.cancelProviderInstall,
                { environmentId, input: { instanceId, operationId } },
                commandOptions,
              ),
            );
          }}
        />
      ) : !provider.installed && provider.setup?.canInstall ? (
        <ActionRow
          icon="arrow.down.circle"
          title={m(msg`Install ${{ provider: name }}`)}
          busy={pending}
          disabled={pending || installError !== null}
          onPress={() =>
            void run(() =>
              runAtomCommand(
                appAtomRegistry,
                serverEnvironment.startProviderInstall,
                target,
                commandOptions,
              ),
            )
          }
        />
      ) : null}
      {needsExternalSetup && provider.setup?.documentationUrl ? (
        <View layout={{ marginLeft: 18, marginRight: 18, marginBottom: 10 }}>
          <OpenLink url={provider.setup.documentationUrl} label={m(msg("Docs"))} />
        </View>
      ) : null}
      {interaction?.type === "deviceCode" ? (
        <>
          <TextBlock
            lines={[m(msg`Enter code ${{ code: interaction.userCode }} on the sign-in page.`)]}
          />
          <ActionRow
            icon="doc.on.doc"
            title={copiedCode ? m(msg("Copied code")) : m(msg("Copy code"))}
            disabled={pending}
            onPress={() => {
              copyText(interaction.userCode);
              setCopiedCodeId(draftId);
            }}
          />
        </>
      ) : null}
      {url !== null && !needsConsent ? (
        <>
          <View layout={{ marginLeft: 18, marginRight: 18, marginBottom: 10 }}>
            <OpenLink url={url} label={m(msg("Open sign-in page"))} />
          </View>
        </>
      ) : null}
      {needsConsent ? (
        <ActionRow
          icon="globe"
          title={m(msg("Allow and show the sign-in link"))}
          disabled={disabled}
          onPress={() => {
            const id = interaction.id;
            void send({ type: "browser", action: "accept" }).then((sent) => {
              if (sent) setConsented(id);
            });
          }}
        />
      ) : null}
      {interaction?.type === "terminal" ? (
        <>
          <TextBlock lines={[interaction.output.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")]} />
          <FieldRow
            key={`${draftId}:input`}
            placeholder={m(msg("Terminal response"))}
            defaultValue=""
            onChange={(text) => setField("input", text)}
          />
          <ActionRow
            icon="arrow.up"
            title={m(msg("Send response"))}
            disabled={disabled}
            onPress={() =>
              void send({ type: "terminal", data: `${fields.input ?? ""}\r` }).then((sent) => {
                if (sent) setValues({ id: "", fields: {} });
              })
            }
          />
        </>
      ) : null}
      {interaction?.type === "credentials" ? (
        <>
          {visibleCredentialFields.map((entry) => (
            <FieldRow
              key={`${draftId}:${entry.name}`}
              placeholder={entry.label}
              defaultValue=""
              onChange={(text) => setField(entry.name, text)}
            />
          ))}
          <ActionRow
            icon={secretCredentialFields.length > 0 ? "lock" : "person.crop.circle"}
            title={
              secretCredentialFields.length > 0 && visibleCredentialFields.length === 0
                ? secretCredentialFields.length > 1
                  ? m(msg("Enter values securely"))
                  : m(msg("Enter securely"))
                : m(msg("Connect"))
            }
            disabled={disabled}
            onPress={() => void submitCredentials()}
          />
        </>
      ) : null}
      {showCallback ? (
        <>
          <FieldRow
            key={`${draftId}:callback`}
            placeholder={m(msg("Final localhost URL"))}
            defaultValue=""
            onChange={(text) => setField("callback", text)}
          />
          <ActionRow
            icon="arrow.right"
            title={m(msg("Continue"))}
            disabled={disabled || !fields.callback?.trim()}
            onPress={() => {
              const flowId = state?.flowId;
              const callbackUrl = fields.callback;
              if (!flowId || callbackUrl === undefined) return;
              void run(() =>
                runAtomCommand(
                  appAtomRegistry,
                  serverEnvironment.completeProviderAuth,
                  {
                    environmentId,
                    input: { instanceId, flowId, callbackUrl },
                  },
                  commandOptions,
                ),
              );
            }}
          />
        </>
      ) : null}
      {active && state.flowId ? (
        <ActionRow
          icon="xmark.circle"
          title={m(msg`Cancel ${{ provider: name }} sign-in`)}
          disabled={pending}
          onPress={() => {
            const flowId = state.flowId!;
            void run(() =>
              runAtomCommand(
                appAtomRegistry,
                serverEnvironment.cancelProviderAuth,
                {
                  environmentId,
                  input: { instanceId, flowId },
                },
                commandOptions,
              ),
            );
          }}
        />
      ) : null}
      {canSignIn ? (
        <ActionRow
          icon="person.crop.circle"
          title={
            signedIn
              ? m(msg("Change account"))
              : primaryMethod && methods.length > 1
                ? /^sign in\b/i.test(primaryMethod.name)
                  ? primaryMethod.name
                  : m(msg`Sign in with ${{ method: primaryMethod.name }}`)
                : m(msg("Sign in"))
          }
          busy={pending}
          disabled={disabled}
          onPress={() => start(primaryMethod?.id)}
        />
      ) : null}
      {showOtherMethods ? (
        <>
          {visibleOtherMethods.map((method) => (
            <ActionRow
              key={method.id}
              icon={method.type === "credentials" ? "person.crop.circle" : "globe"}
              title={
                signedIn
                  ? m(msg`Change account: ${{ method: method.name }}`)
                  : m(msg`Sign in with ${{ method: method.name }}`)
              }
              disabled={disabled}
              onPress={() => start(method.id)}
            />
          ))}
          {otherMethods.length > INITIAL_OTHER_METHODS_VISIBLE ? (
            <ActionRow
              icon="ellipsis"
              title={
                showAllMethods
                  ? m(msg("Show fewer"))
                  : m(msg`Show all ${{ count: otherMethods.length }} other methods`)
              }
              disabled={disabled}
              onPress={() => setShowAllMethods((open) => !open)}
            />
          ) : null}
        </>
      ) : null}
      {canSignOut ? (
        <GroupedRow
          icon="rectangle.portrait.and.arrow.right"
          title={m(msg("Sign out"))}
          tint={theme.danger}
          disabled={disabled}
          onPress={() => void signOut()}
        />
      ) : null}
      {error !== null || authError !== null || installError !== null ? (
        <TextBlock lines={[error ?? authError ?? installError]} tone="danger" />
      ) : null}
    </View>
  );
}

/** apps/mobile's ProviderAccountSummary: the account email stays masked until tapped. */
function ProviderAccountSummary(props: {
  readonly name: string;
  readonly status: string | null | undefined;
  readonly email: string | undefined;
}) {
  const theme = useTheme();
  const [revealed, setRevealed] = useState(false);
  const content = (
    <View layout={{ gap: 4, paddingLeft: 18, paddingRight: 18, paddingTop: 14, paddingBottom: 14 }}>
      <Text fontSize={17} color={theme.foreground} numberOfLines={1} iosRenderer="core-text">
        {props.name}
      </Text>
      <Text fontSize={14} color={theme.secondary} numberOfLines={0} lineHeight={19}>
        {props.email
          ? `${props.status} · ${revealed ? props.email : "••••••@••••••"}`
          : (props.status ?? "")}
      </Text>
    </View>
  );
  if (!props.email) return content;
  return <Pressable onPress={() => setRevealed((value) => !value)}>{content}</Pressable>;
}

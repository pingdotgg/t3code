import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  canStartChat,
  freeModelsUnavailable,
  freeStartProvider,
  HOST_PREREQUISITE_NAMES,
  installBlockedBy,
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
  type ProviderInstanceConfig,
  type ServerProvider,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-i18n";
import { useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";

import { environmentPresentations } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { OpenLink } from "../../ui/OpenLink.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { chooseOption, showAlert } from "../../ui/uikit.ts";
import { AddClaudeAccount, ClaudeAccount } from "./ClaudeAccounts.tsx";
import { CLAUDE_DRIVER } from "./claudeAccounts.ts";
import { ActionRow, FieldRow, Note, SettingsPage, TextBlock } from "./controls.tsx";
import { type SettingsTarget, settingsTargetsAtom } from "./EnvironmentPicker.tsx";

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
    (provider.setup?.canInstall && !provider.installed) ||
    (provider.driver === "acpRegistry" && provider.installed),
  );
}

function enabledProviderInstance(
  provider: ServerProvider,
  existing: ProviderInstanceConfig | undefined,
): ProviderInstanceConfig {
  return { ...(existing ?? { driver: provider.driver }), enabled: true };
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
  const noAgentReady = !providers.some(canStartChat);
  const missing = AsyncResult.getOrElse(prerequisites, () => null)?.missing ?? [];
  // OpenCode's install script needs curl, which only the computer can install.
  const candidate = noAgentReady ? freeStartProvider(providers) : null;
  const free =
    candidate !== null && installBlockedBy(candidate, missing) === null ? candidate : null;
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
  const { provider } = props;
  const environmentId = props.environment.environmentId;
  const m = useMessages();
  const theme = useTheme();
  const instanceId = provider.instanceId;
  const target = { environmentId, input: { instanceId } };
  const authResult = useAtomValue(serverEnvironment.providerAuthState(target));
  const state = AsyncResult.getOrElse(authResult, () => null);
  const install = AsyncResult.getOrElse(
    useAtomValue(serverEnvironment.providerInstallState(target)),
    () => null,
  );
  const installing =
    provider.setup?.canInstall === true &&
    (install?.phase === "downloading" ||
      install?.phase === "extracting" ||
      install?.phase === "verifying");
  const authError =
    authResult._tag === "Failure" ? m(msg("Could not read the sign-in state.")) : null;
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [consented, setConsented] = useState<string | null>(null);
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
  const signedIn =
    provider.auth.status === "authenticated" ||
    (provider.auth.status === "unknown" && state?.phase === "succeeded");
  const discovering =
    provider.driver === "acpRegistry" &&
    !active &&
    !signedIn &&
    authError === null &&
    state?.methods === undefined;
  const needsExternalSetup =
    provider.installed &&
    !active &&
    !signedIn &&
    (provider.setup?.canAuthenticate === false ||
      (provider.driver === "acpRegistry" && state?.methods?.length === 0));
  const canSignIn = !active && !needsExternalSetup && provider.enabled && provider.installed;
  const canSignOut =
    !active && signedIn && (provider.auth.canLogout ?? provider.setup?.canAuthenticate) === true;
  const disabled = pending || authError !== null || discovering || state === null;
  const url: string | null =
    (interaction?.type === "browser" || interaction?.type === "deviceCode"
      ? interaction.url
      : state?.authorizationUrl) ?? null;
  const needsConsent =
    interaction?.type === "browser" && interaction.requiresConsent && consented !== interaction.id;
  const showCallback =
    url !== null &&
    (interaction?.type === "browser" ? interaction.acceptsCallback === true : !interaction);

  const run = async (command: () => Promise<AtomCommandResult<unknown, unknown>>) => {
    if (pending) return false;
    setPending(true);
    setError(null);
    const result = await command();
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
      runAtomCommand(appAtomRegistry, serverEnvironment.respondProviderAuth, {
        environmentId,
        input: { instanceId, flowId, interactionId: interaction.id, response },
      }),
    );
  };
  const start = (methodId?: string) =>
    void run(() =>
      runAtomCommand(
        appAtomRegistry,
        serverEnvironment.startProviderAuth,
        methodId === undefined ? target : { environmentId, input: { instanceId, methodId } },
      ),
    );

  const status =
    active || state?.phase === "failed" || state?.phase === "cancelled"
      ? state.message
      : !provider.enabled
        ? m(msg("Turned off"))
        : installing
          ? m(msg("Installing…"))
          : signedIn
            ? m(msg("Signed in"))
            : discovering
              ? m(msg("Discovering sign-in methods…"))
              : needsExternalSetup
                ? m(
                    msg(
                      "No in-app sign-in advertised. Follow the provider's docs to finish setup.",
                    ),
                  )
                : !provider.installed
                  ? install?.phase === "failed" && install.message
                    ? install.message
                    : m(msg("Not installed"))
                  : provider.auth.status === "unknown" && provider.auth.label
                    ? provider.auth.label
                    : m(msg("Not signed in"));
  const methods = state?.methods ?? [];
  const name = provider.displayName ?? provider.driver;
  const email = signedIn && !active && provider.enabled ? provider.auth.email?.trim() : undefined;
  const signOut = async () => {
    const choice = await showAlert(
      m(msg("Sign out?")),
      m(
        msg`Running threads sharing this sign-in on ${{ environment: props.environment.label }} will stop. Thread history is kept.`,
      ),
      [
        { title: m(msg("Cancel")), style: "cancel" },
        { title: m(msg("Sign out")), style: "destructive" },
      ],
    );
    if (choice !== 1) return;
    void run(() => runAtomCommand(appAtomRegistry, serverEnvironment.logoutProviderAuth, target));
  };

  return (
    <View>
      <ProviderAccountSummary key={email} name={name} status={status} email={email} />
      {needsExternalSetup && provider.setup?.documentationUrl ? (
        <View layout={{ marginLeft: 18, marginRight: 18, marginBottom: 10 }}>
          <OpenLink url={provider.setup.documentationUrl} label={m(msg("Docs"))} />
        </View>
      ) : null}
      {interaction?.type === "deviceCode" ? (
        <TextBlock
          lines={[m(msg`Enter code ${{ code: interaction.userCode }} on the sign-in page.`)]}
        />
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
          {interaction.fields.map((entry) => (
            <FieldRow
              key={`${draftId}:${entry.name}`}
              placeholder={entry.label}
              defaultValue=""
              onChange={(text) => setField(entry.name, text)}
            />
          ))}
          <ActionRow
            icon="person.crop.circle"
            title={m(msg("Connect"))}
            disabled={disabled}
            onPress={() =>
              void send({ type: "credentials", values: fields }).then((sent) => {
                if (sent) setValues({ id: "", fields: {} });
              })
            }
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
                runAtomCommand(appAtomRegistry, serverEnvironment.completeProviderAuth, {
                  environmentId,
                  input: { instanceId, flowId, callbackUrl },
                }),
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
              runAtomCommand(appAtomRegistry, serverEnvironment.cancelProviderAuth, {
                environmentId,
                input: { instanceId, flowId },
              }),
            );
          }}
        />
      ) : null}
      {!provider.enabled ? (
        <ActionRow
          icon="power"
          title={m(msg`Turn on ${{ provider: name }}`)}
          busy={pending}
          onPress={() => {
            const existing = props.environment.serverConfig.settings.providerInstances[instanceId];
            void run(() =>
              runAtomCommand(appAtomRegistry, serverEnvironment.mutateProviderInstance, {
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
            );
          }}
        />
      ) : installing && install?.operationId ? (
        <ActionRow
          icon="xmark.circle"
          title={m(msg`Cancel ${{ provider: name }} install`)}
          disabled={pending}
          onPress={() => {
            const operationId = install.operationId!;
            void run(() =>
              runAtomCommand(appAtomRegistry, serverEnvironment.cancelProviderInstall, {
                environmentId,
                input: { instanceId, operationId },
              }),
            );
          }}
        />
      ) : !provider.installed && provider.setup?.canInstall ? (
        <ActionRow
          icon="arrow.down.circle"
          title={m(msg`Install ${{ provider: name }}`)}
          busy={pending}
          onPress={() =>
            void run(() =>
              runAtomCommand(appAtomRegistry, serverEnvironment.startProviderInstall, target),
            )
          }
        />
      ) : null}
      {canSignIn ? (
        <ActionRow
          icon="person.crop.circle"
          title={signedIn ? m(msg("Change account")) : m(msg("Sign in"))}
          busy={pending}
          disabled={disabled}
          onPress={() => {
            if (methods.length <= 1) return start();
            // A provider with many sign-in methods, such as OpenCode, picks one from a sheet.
            void chooseOption(
              m(msg("Sign in with")),
              methods.map((method) => ({ title: method.name, selected: false })),
            ).then((index) => {
              const method = methods[index];
              if (method) start(method.id);
            });
          }}
        />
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
      {error !== null || authError !== null ? (
        <TextBlock lines={[error ?? authError]} tone="danger" />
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

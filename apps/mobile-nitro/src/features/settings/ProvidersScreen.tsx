import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthProvidersManageScope,
  isManagedDriverAllowed,
  type EnvironmentId,
  type ProviderAuthResponse,
  type ServerProvider,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { useState } from "react";
import { TextInput, View } from "react-nitro-renderer";

import { environmentPresentations } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { useTheme } from "../../ui/theme.ts";
import { ActionRow, ConfirmRow, FieldRow, Note, SettingsPage, TextBlock } from "./controls.tsx";
import { type SettingsTarget, settingsTargetsAtom } from "./EnvironmentPicker.tsx";

const CLAUDE_DRIVER = "claudeAgent";

export function ProvidersScreen() {
  const targets = useAtomValue(settingsTargetsAtom);
  const providersByEnvironment = useAtomValue(environmentPresentations.providersByEnvironmentAtom);
  return (
    <SettingsPage>
      {targets.length === 0 ? <Note>Connect an environment to manage its providers.</Note> : null}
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
    provider.setup?.canAuthenticate || (provider.driver === "acpRegistry" && provider.installed),
  );
}

function EnvironmentProviders(props: {
  readonly target: SettingsTarget;
  readonly providers: ReadonlyArray<ServerProvider>;
}) {
  const canManage = useEnvironmentScope(props.target.environmentId, AuthProvidersManageScope);
  const accounts = props.providers.filter(canManageProvider);
  // Claude has no in-app sign-in; each account is its own instance on a signed-in config folder.
  const claudeAccounts = props.providers.filter(
    (provider) => provider.driver === CLAUDE_DRIVER && !canManageProvider(provider),
  );
  if (!canManage) {
    return (
      <GroupedSection title={props.target.label}>
        <TextBlock
          title="Limited permissions"
          lines={[
            `This session can view ${props.target.label}'s providers but can't change their settings.`,
          ]}
        />
      </GroupedSection>
    );
  }
  return (
    <GroupedSection
      title={props.target.label}
      footer="Adding Claude accounts is not in the trial yet; add them from web or desktop Settings."
    >
      {accounts.map((provider) => (
        <ProviderAccount
          key={provider.instanceId}
          environmentId={props.target.environmentId}
          environmentLabel={props.target.label}
          provider={provider}
        />
      ))}
      {accounts.length === 0 ? (
        <TextBlock
          lines={["Configure a provider with in-app sign-in in web or desktop Settings."]}
        />
      ) : null}
      {claudeAccounts.map((provider) => (
        <TextBlock
          key={provider.instanceId}
          title={provider.displayName ?? "Claude"}
          lines={[
            provider.auth.status === "authenticated"
              ? `Signed in${provider.auth.email ? ` · ${provider.auth.email}` : ""}`
              : "Not signed in. Run claude login on the environment's machine.",
          ]}
        />
      ))}
    </GroupedSection>
  );
}

function ProviderAccount(props: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly provider: ServerProvider;
}) {
  const theme = useTheme();
  const { environmentId, provider } = props;
  const instanceId = provider.instanceId;
  const target = { environmentId, input: { instanceId } };
  const authResult = useAtomValue(serverEnvironment.providerAuthState(target));
  const state = AsyncResult.getOrElse(authResult, () => null);
  const authError = authResult._tag === "Failure" ? "Could not read the sign-in state." : null;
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
          ? (errorDisplayMessage(failure) ?? failure.message)
          : "Could not update provider sign-in.",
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
        ? "Turned off"
        : signedIn
          ? `Signed in${provider.auth.email ? ` · ${provider.auth.email}` : ""}`
          : discovering
            ? "Discovering sign-in methods…"
            : needsExternalSetup
              ? "No in-app sign-in advertised. Follow the provider's docs to finish setup."
              : !provider.installed
                ? "Not installed"
                : "Not signed in";
  const methods = state?.methods ?? [];

  return (
    <View>
      <TextBlock
        title={provider.displayName ?? provider.driver}
        lines={[status, needsExternalSetup ? provider.setup?.documentationUrl : undefined]}
      />
      {interaction?.type === "deviceCode" ? (
        <TextBlock lines={[`Enter code ${interaction.userCode} on the sign-in page.`]} />
      ) : null}
      {url !== null && !needsConsent ? (
        <>
          <TextBlock
            lines={[
              "Opening links is not in the trial yet. Copy this sign-in link into a browser:",
            ]}
          />
          <View
            layout={{
              marginLeft: 18,
              marginRight: 18,
              paddingLeft: 12,
              paddingRight: 12,
              marginBottom: 10,
            }}
            style={{ background: theme.screen, cornerRadius: 12 }}
          >
            <TextInput key={url} defaultValue={url} multiline layout={{ minHeight: 44 }} />
          </View>
        </>
      ) : null}
      {needsConsent ? (
        <ActionRow
          icon="globe"
          title="Allow and show the sign-in link"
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
            placeholder="Terminal response"
            defaultValue=""
            onChange={(text) => setField("input", text)}
          />
          <ActionRow
            icon="arrow.up"
            title="Send response"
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
            title="Connect"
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
            placeholder="Final localhost URL"
            defaultValue=""
            onChange={(text) => setField("callback", text)}
          />
          <ActionRow
            icon="arrow.right"
            title="Continue"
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
          title="Cancel sign-in"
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
      {canSignIn && methods.length > 1 ? (
        methods.map((method) => (
          <ActionRow
            key={method.id}
            icon="person.crop.circle"
            title={signedIn ? `Change account: ${method.name}` : `Sign in with ${method.name}`}
            disabled={disabled}
            onPress={() => start(method.id)}
          />
        ))
      ) : canSignIn ? (
        <ActionRow
          icon="person.crop.circle"
          title={signedIn ? "Change account" : "Sign in"}
          busy={pending}
          disabled={disabled}
          onPress={() => start()}
        />
      ) : null}
      {canSignOut ? (
        <ConfirmRow
          icon="rectangle.portrait.and.arrow.right"
          title="Sign out"
          confirmTitle={`Sign out? Running threads sharing this sign-in on ${props.environmentLabel} will stop.`}
          destructive
          disabled={disabled}
          onConfirm={() =>
            void run(() =>
              runAtomCommand(appAtomRegistry, serverEnvironment.logoutProviderAuth, target),
            )
          }
        />
      ) : null}
      {error !== null || authError !== null ? (
        <TextBlock lines={[error ?? authError]} tone="danger" />
      ) : null}
    </View>
  );
}

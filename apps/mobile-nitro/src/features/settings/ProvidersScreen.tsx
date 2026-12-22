import { useAtomValue } from "@effect/atom-react";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  CLAUDE_DRIVER,
  deriveProviderInstanceRows,
  describeProviderInstance,
} from "@t3tools/client-runtime/provider-instance-settings";
import { normalizeProviderAccentColor } from "@t3tools/client-runtime/state/provider-instance-display";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  AuthProvidersManageScope,
  isManagedDriverAllowed,
  PROVIDER_DISPLAY_NAMES,
  type EnvironmentId,
  type ProjectId,
  type ProviderAuthResponse,
  type ServerProvider,
} from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-i18n";
import { useState } from "react";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";

import type { SettingsRoutes } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { OpenLink } from "../../ui/OpenLink.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { promptSecret, showAlert } from "../../ui/uikit.ts";
import { ProviderIcon } from "../modelPicker/ProviderIcon.tsx";
import { AddClaudeAccount } from "./ClaudeAccounts.tsx";
import { ActionRow, FieldRow, Note, SettingsPage, TextBlock } from "./controls.tsx";
import {
  settingsConfigPendingAtom,
  type SettingsTarget,
  useSettingsEnvironmentMenu,
  useSettingsScopeFilter,
} from "./EnvironmentPicker.tsx";

export function ProvidersScreen() {
  const m = useMessages();
  const environmentMenu = useSettingsEnvironmentMenu();
  const { selectedTargets, projectGroups, selectedProjectKey } = useSettingsScopeFilter();
  const configPending = useAtomValue(settingsConfigPendingAtom);
  const project = projectGroups.find((group) => group.key === selectedProjectKey);
  return (
    <>
      <NavigationBar
        itemStyle="standard"
        title={{ text: m(msg("Providers")) }}
        {...(environmentMenu.filters === null ? {} : { filters: environmentMenu.filters })}
      />
      <SettingsPage lazy>
        {selectedTargets.length === 0 ? (
          <Note>
            {configPending ? m(msg("Loading…")) : m(msg("Select a connected environment."))}
          </Note>
        ) : null}
        {selectedTargets.map((target) => (
          <EnvironmentProviders
            key={target.environmentId}
            target={target}
            projectId={
              project?.members.find(
                (member) => member.project.environmentId === target.environmentId,
              )?.project.id ?? null
            }
          />
        ))}
      </SettingsPage>
    </>
  );
}

export function canManageProvider(provider: ServerProvider) {
  return Boolean(
    provider.setup?.canAuthenticate || (provider.driver === "acpRegistry" && provider.installed),
  );
}

function EnvironmentProviders(props: {
  readonly target: SettingsTarget;
  readonly projectId: ProjectId | null;
}) {
  const { target, projectId } = props;
  const { environmentId, serverConfig } = target;
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const canManage = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  const providers = useAtomValue(serverEnvironment.providersValueAtom(environmentId)) ?? [];
  const rows = deriveProviderInstanceRows(serverConfig.settings, providers);
  const canAddClaude =
    canManage && isManagedDriverAllowed(serverConfig.managedPolicy, CLAUDE_DRIVER);
  return (
    <GroupedSection
      title={target.label}
      {...(canManage
        ? {}
        : {
            footer: m(
              msg`This session can view ${{ environment: target.label }}'s providers but can't change their settings.`,
            ),
          })}
    >
      {rows.map((row) => {
        const { enablement, instance, name, provider, summary } = describeProviderInstance(
          { config: serverConfig, providers, row, projectId },
          m,
        );
        return (
          <ProviderRow
            key={row.instanceId}
            driver={row.driver}
            iconUrl={provider?.iconUrl}
            accentColor={normalizeProviderAccentColor(instance.accentColor)}
            name={name}
            status={[
              summary.headline,
              enablement.override === undefined ? null : m(msg("Overridden for this project")),
            ]
              .filter(Boolean)
              .join(" · ")}
            onPress={() =>
              navigation.push("Provider", { environmentId, instanceId: row.instanceId })
            }
          />
        );
      })}
      {rows.length === 0 ? <TextBlock lines={[m(msg("No providers configured."))]} /> : null}
      {canAddClaude ? <AddClaudeAccount key="add-claude" environment={target} /> : null}
    </GroupedSection>
  );
}

function ProviderRow(props: {
  readonly driver: string;
  readonly iconUrl: string | null | undefined;
  readonly accentColor: string | undefined;
  readonly name: string;
  readonly status: string;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  return (
    <Pressable
      onPress={props.onPress}
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        minHeight: 64,
        paddingLeft: 18,
        paddingRight: 18,
        paddingTop: 12,
        paddingBottom: 12,
      }}
    >
      <View layout={{ width: 22, height: 22 }}>
        <ProviderIcon driver={props.driver} iconUrl={props.iconUrl} size={22} />
        {props.accentColor === undefined ? null : (
          <View
            layout={{ position: "absolute", right: -4, bottom: -4, width: 10, height: 10 }}
            style={{ background: props.accentColor, cornerRadius: 5 }}
          />
        )}
      </View>
      <View layout={{ flex: 1, gap: 2 }}>
        <Text fontSize={17} color={theme.foreground} numberOfLines={1} iosRenderer="core-text">
          {props.name}
        </Text>
        <Text fontSize={14} color={theme.secondary} numberOfLines={2}>
          {props.status}
        </Text>
      </View>
      <Icon name="chevron.right" size={16} color={theme.chevron} />
    </Pressable>
  );
}

export function ProviderAccount(props: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly provider: ServerProvider;
}) {
  const { environmentId, provider } = props;
  const m = useMessages();
  const theme = useTheme();
  const instanceId = provider.instanceId;
  const target = { environmentId, input: { instanceId } };
  const authResult = useAtomValue(serverEnvironment.providerAuthState(target));
  const state = AsyncResult.getOrElse(authResult, () => null);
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
  const callbackIsCode = interaction?.type === "browser" && interaction.callbackKind === "code";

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
  const complete = (callbackUrl: string | undefined) => {
    const flowId = state?.flowId;
    if (!flowId || !callbackUrl?.trim()) return;
    void run(() =>
      runAtomCommand(appAtomRegistry, serverEnvironment.completeProviderAuth, {
        environmentId,
        input: { instanceId, flowId, callbackUrl },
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
        : signedIn
          ? m(msg("Signed in"))
          : discovering
            ? m(msg("Discovering sign-in methods…"))
            : needsExternalSetup
              ? m(msg("No in-app sign-in advertised. Follow the provider's docs to finish setup."))
              : !provider.installed
                ? m(msg("Not installed"))
                : m(msg("Not signed in"));
  const methods = state?.methods ?? [];
  const providerName = PROVIDER_DISPLAY_NAMES[provider.driver] ?? provider.driver;
  const name = provider.displayName ?? providerName;
  const email = signedIn && !active && provider.enabled ? provider.auth.email?.trim() : undefined;
  const signOut = async () => {
    const choice = await showAlert(
      m(msg("Sign out?")),
      m(
        msg`Running threads sharing this sign-in on ${{ environment: props.environmentLabel }} will stop. Thread history is kept.`,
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
      <ProviderAccountSummary
        key={email}
        provider={provider}
        name={name}
        status={
          name === providerName || provider.driver === "acpRegistry"
            ? status
            : [providerName, status].filter(Boolean).join(" · ")
        }
        email={email}
      />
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
      {showCallback && callbackIsCode ? (
        <ActionRow
          icon="key"
          title={m(msg("Paste the code"))}
          disabled={disabled}
          onPress={() =>
            void promptSecret({
              title: name,
              placeholder: m(msg("Paste the code")),
              confirmText: m(msg("Continue")),
            }).then(complete)
          }
        />
      ) : showCallback ? (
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
            onPress={() => complete(fields.callback)}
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
      {canSignIn && methods.length > 1 ? (
        methods.map((method) => (
          <ActionRow
            key={method.id}
            icon="person.crop.circle"
            title={
              signedIn
                ? m(msg`Change account: ${{ method: method.name }}`)
                : m(msg`Sign in with ${{ method: method.name }}`)
            }
            disabled={disabled}
            onPress={() => start(method.id)}
          />
        ))
      ) : canSignIn ? (
        <ActionRow
          icon="person.crop.circle"
          title={signedIn ? m(msg("Change account")) : m(msg("Sign in"))}
          busy={pending}
          disabled={disabled}
          onPress={() => start()}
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
  readonly provider: ServerProvider;
  readonly name: string;
  readonly status: string | null | undefined;
  readonly email: string | undefined;
}) {
  const theme = useTheme();
  const [revealed, setRevealed] = useState(false);
  const content = (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        paddingLeft: 18,
        paddingRight: 18,
        paddingTop: 14,
        paddingBottom: 14,
      }}
    >
      <ProviderIcon driver={props.provider.driver} iconUrl={props.provider.iconUrl} size={22} />
      <View layout={{ flex: 1, gap: 4 }}>
        <Text fontSize={17} color={theme.foreground} numberOfLines={1} iosRenderer="core-text">
          {props.name}
        </Text>
        <Text fontSize={14} color={theme.secondary} numberOfLines={0} lineHeight={19}>
          {props.email
            ? `${props.status} · ${revealed ? props.email : "••••••@••••••"}`
            : (props.status ?? "")}
        </Text>
      </View>
    </View>
  );
  if (!props.email) return content;
  return <Pressable onPress={() => setRevealed((value) => !value)}>{content}</Pressable>;
}

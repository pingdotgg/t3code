import { useAtomValue, useAtomRefresh } from "@effect/atom-react";
import {
  CHATGPT_ACCOUNT_HINT,
  CHATGPT_SIGN_OUT_HINT,
  chatGptSignInHint,
  chatGptSignOutWarning,
  savedChatGptAccounts,
  signInChoices,
} from "@t3tools/client-runtime/chatgpt-accounts";
import { canSignOutOfAcpAgent } from "@t3tools/client-runtime/acp-sessions";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  isDiscoveringSignInMethods,
  isProviderSignedIn,
  isProviderSignInActive,
  plaintextStorageQuestion,
  providerAccountHasContent,
  providerAccountStatus,
  providerNames,
  providerSignOutBlocked,
  providerSignOutNote,
  providerUsesCredentials,
  signsInOutsideApp,
} from "@t3tools/client-runtime/provider-sign-in";
import {
  type ApiGateway,
  type GatewayCatalogModel,
  createGatewayRefreshAtom,
  gatewayCatalogRows,
  gatewayRefreshKey,
  gatewayTestPrompt,
  gatewayTestResult,
  gatewaysInScope,
} from "@t3tools/client-runtime/api-gateways";
import { newProviderEnvironments, newProviderOptions } from "@t3tools/client-runtime/new-provider";
import {
  type ProviderAccountRow,
  type ProvidersEnvironment,
  providerCellKey,
  providerRowNote,
  providerRowVersion,
  providersReadOnlyNote,
} from "@t3tools/client-runtime/providers-matrix";
import { refreshProvidersOn } from "@t3tools/client-runtime/refresh-providers";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type { AcpRegistryUrlAuthAction } from "@t3tools/contracts/acpRegistry";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  providerInstallStep,
  providerNeedsInstall,
} from "@t3tools/client-runtime/provider-install";
import type {
  ProviderAuthMethod,
  ProviderAuthResponse,
  ProviderInstallState,
} from "@t3tools/contracts/providerSetup";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { type ReactNode, useRef, useState } from "react";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useFormattingLocale, useMessages } from "../../i18n/messages.ts";
import { copyText, openUrl, t3Platform } from "../../platform/native.ts";

import type { SettingsRoutes } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { ActivityIndicator } from "../../ui/ActivityIndicator.tsx";
import { RowButton } from "../../ui/Button.tsx";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { chooseOption, confirm, showAlert } from "../../ui/uikit.ts";
import { ProviderIcon } from "../modelPicker/ProviderIcon.tsx";
import { startAddProvider } from "./addProviderEditor.ts";
import { ActionRow, FieldRow, Note, SettingsPage, TextBlock } from "./controls.tsx";
import { EllipsisMenu, type EllipsisMenuItem } from "./EllipsisMenu.tsx";
import { EnvironmentMatrix, MatrixListRow } from "./EnvironmentMatrix.tsx";
import { SettingsFilterBar, useSettingsScopeFilter } from "./EnvironmentPicker.tsx";
import { ProblemRow, showReason } from "./ProblemRow.tsx";
import type { ProviderSignInKeyRow } from "./ProviderFields.tsx";
import { ProvidersAdvancedSection } from "./ProvidersAdvancedSection.tsx";
import { useProviderAccounts } from "./providers.ts";
import { TextGeneratorsSection } from "./TextGeneratorScreens.tsx";
import { UpdateAllProviders } from "./UpdateAllProviders.tsx";
import { UsageSourcesSection } from "./UsageSourceScreens.tsx";

const refreshAtom = createGatewayRefreshAtom(serverEnvironment.refreshProviders);

/** apps/mobile's Settings → Providers: every account once, with its state on each environment. */
export function ProvidersScreen() {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const { scopeConfigPending } = useSettingsScopeFilter();
  const { environments, online, rows, projectSelected } = useProviderAccounts();
  const gateways = gatewaysInScope(projectSelected ? [] : online);
  const check = refreshAtom(gatewayRefreshKey(gateways));
  const result = useAtomValue(check);
  const refreshGateways = useAtomRefresh(check);
  const { featured, more, agents } = newProviderOptions(
    newProviderEnvironments(online, projectSelected),
  );
  const readOnly = providersReadOnlyNote(online);
  const [refreshing, setRefreshing] = useState(false);
  const refreshPending = useRef(false);
  const refresh = async () => {
    if (refreshPending.current) return;
    refreshPending.current = true;
    setRefreshing(true);
    const problem = await refreshProvidersOn(
      online,
      (target) =>
        runAtomCommand(appAtomRegistry, serverEnvironment.refreshProviders, target, {
          reportFailure: false,
        }),
      m,
    );
    refreshPending.current = false;
    setRefreshing(false);
    if (problem !== null) void showReason(m(msg("Could not refresh providers")), problem);
  };
  const open = (row: ProviderAccountRow) => {
    const [cell, ...others] = row.cells;
    if (cell !== undefined && others.length === 0) {
      navigation.push("Provider", {
        environmentId: cell.environment.environmentId,
        instanceId: cell.instance.instanceId,
      });
    } else {
      navigation.push("ProviderEnvironments", { accountKeys: row.keys });
    }
  };
  const openAdded: Parameters<typeof startAddProvider>[1] = (instanceId, environmentIds) => {
    const [environmentId, ...others] = environmentIds;
    if (environmentId === undefined || !navigation.isFocused()) return;
    if (others.length === 0) {
      navigation.push("Provider", { environmentId, instanceId });
    } else {
      navigation.push("ProviderEnvironments", {
        accountKeys: environmentIds.map((id) => providerCellKey(id, instanceId)),
      });
    }
  };
  return (
    <>
      <SettingsFilterBar title={m(msg("Providers"))} />
      <SettingsPage
        lazy
        {...(online.length === 0
          ? {}
          : { refreshControl: { refreshing, onRefresh: () => void refresh() } })}
      >
        {online.length === 0 || projectSelected ? null : (
          <UpdateAllProviders
            // A failure belongs to the environments it ran on.
            key={`update-all:${environments.map(({ environmentId }) => environmentId).join()}`}
            environments={online}
          />
        )}
        {online.length === 0 ? (
          <Note key="none">
            {scopeConfigPending
              ? m(msg("Loading…"))
              : projectSelected
                ? m(msg("Select a project with a checkout on a connected environment."))
                : m(msg("Select a connected environment."))}
          </Note>
        ) : (
          <EnvironmentMatrix
            key="accounts"
            rows={rows}
            environments={online}
            renderIcon={(row) => <ProviderAccountIcon row={row} />}
            aside={(row) => providerRowVersion(row, m)}
            note={(row) => providerRowNote(row, m)}
            onOpen={open}
            {...(readOnly === undefined ? {} : { footer: m(readOnly) })}
          >
            {rows.length > 0 ? null : (
              <MatrixListRow
                key="empty"
                dimmed
                title={
                  online.some(({ config }) => config === null)
                    ? m(msg("Loading…"))
                    : m(msg("No providers configured."))
                }
              />
            )}
            {featured.length + more.length + agents.length > 0 ? (
              <ActionRow
                key="add"
                icon="plus"
                title={m(msg({ context: "verb, adds a provider" })`Add provider`)}
                onPress={() => {
                  startAddProvider(environments, openAdded, (pages) => {
                    for (const page of pages) navigation.push(...page);
                  });
                  navigation.navigate("AddProvider");
                }}
              />
            ) : null}
          </EnvironmentMatrix>
        )}
        {gateways.length ? (
          <GatewayCatalog
            key="gateways"
            gateways={gateways}
            environments={online}
            refreshing={result.waiting}
            failed={result._tag === "Success" && result.value}
            onRefresh={refreshGateways}
          />
        ) : null}
        {online.length === 0 || projectSelected ? null : (
          <UsageSourcesSection key="usage" environments={environments} online={online} />
        )}
        {online.length === 0 || projectSelected ? null : (
          <TextGeneratorsSection key="generators" environments={environments} online={online} />
        )}
        {projectSelected ? null : <ProvidersAdvancedSection key="advanced" online={online} />}
      </SettingsPage>
    </>
  );
}

function GatewayCatalog(props: {
  readonly gateways: ReadonlyArray<ApiGateway>;
  readonly environments: ReadonlyArray<ProvidersEnvironment>;
  readonly refreshing: boolean;
  readonly failed: boolean;
  readonly onRefresh: () => void;
}) {
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const m = useMessages();
  const [query, setQuery] = useState("");
  const [limit, setLimit] = useState(20);
  const [testing, setTesting] = useState<string | null>(null);
  const running = useRef(false);
  const catalog = gatewayCatalogRows(
    props.gateways,
    props.environments,
    query,
    limit,
    useFormattingLocale(),
    m,
  );
  const testLabel = m(msg("Test model"));
  const choose = async ({ id, choices }: GatewayCatalogModel) => {
    const index =
      choices.length === 1
        ? 0
        : await chooseOption(
            testLabel,
            choices.map(({ title }) => ({ title, selected: false })),
          );
    const gateway = choices[index]?.gateway;
    if (!gateway || !navigation.isFocused()) return;
    const confirmed = await confirm({
      title: testLabel,
      message: gatewayTestPrompt(gateway, id, m),
      confirmText: testLabel,
    });
    if (!confirmed) return;
    setTesting(id);
    const result = await runAtomCommand(
      appAtomRegistry,
      serverEnvironment.testApiGateway,
      {
        environmentId: gateway.environmentId,
        input: { instanceId: gateway.instanceId, model: id },
      },
      { reportFailure: false },
    );
    if (navigation.isFocused()) await showAlert(testLabel, gatewayTestResult(result, m));
  };
  const test = (model: GatewayCatalogModel) => {
    if (running.current) return;
    running.current = true;
    void choose(model).finally(() => {
      running.current = false;
      setTesting(null);
    });
  };
  return (
    <GroupedSection title={m(msg("API gateways"))} separated>
      {catalog.canRefresh ? (
        <ActionRow
          key="refresh"
          icon="arrow.clockwise"
          title={m(msg("Refresh"))}
          busyTitle={m(msg("Refreshing…"))}
          busy={props.refreshing}
          spinner
          problem={
            props.failed && !props.refreshing ? m(msg("Could not refresh providers")) : undefined
          }
          onPress={props.onRefresh}
        />
      ) : null}
      {catalog.showSearch ? (
        <FieldRow
          key="search"
          placeholder={m(msg("Search models or gateways"))}
          defaultValue={query}
          verbatim
          onChange={(text) => {
            setQuery(text);
            setLimit(20);
          }}
        />
      ) : null}
      {catalog.notices.map(({ gateway: { environmentId, instanceId }, title, note }) => (
        <MatrixListRow
          key={providerCellKey(environmentId, instanceId)}
          title={title}
          note={note}
          chevron
          onPress={() => navigation.push("Provider", { environmentId, instanceId })}
        />
      ))}
      {!catalog.models.length && !catalog.notices.length ? (
        <MatrixListRow key="empty" dimmed title={m(msg("No models found"))} />
      ) : null}
      {catalog.models.map((model) => (
        <MatrixListRow
          key={`model:${model.id}`}
          title={model.title}
          note={{ tone: "muted", text: model.note }}
          {...(model.choices.length
            ? {
                action: testing === model.id ? m(msg("Checking…")) : testLabel,
                disabled: testing !== null,
                onPress: () => test(model),
              }
            : {})}
        />
      ))}
      {catalog.more ? (
        <ActionRow
          key="more"
          icon="plus"
          title={m(msg("Show more"))}
          onPress={() => setLimit(limit + 50)}
        />
      ) : null}
    </GroupedSection>
  );
}

const NO_INSTALLATION_ATOM = Atom.make(AsyncResult.initial<ProviderInstallState>(false)).pipe(
  Atom.withLabel("nitro:provider-installation:none"),
);

/** An account's provider logo, with a dot in its accent color. */
function ProviderAccountIcon({ row }: { readonly row: ProviderAccountRow }) {
  return (
    <View layout={{ width: 22, height: 22 }}>
      <ProviderIcon driver={row.driver} iconUrl={row.iconUrl} size={22} />
      {row.accentColor === undefined ? null : (
        <View
          layout={{ position: "absolute", right: -4, bottom: -4, width: 10, height: 10 }}
          style={{ background: row.accentColor, cornerRadius: 5 }}
        />
      )}
    </View>
  );
}

export function ProviderAccount(props: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  /** Replaces "Account", such as where several environments each have one. */
  readonly title?: string;
  /** Kept without anything to say or do, where the page would otherwise be empty. */
  readonly always?: boolean;
  readonly signInKey?: ProviderSignInKeyRow | null;
  readonly provider: ServerProvider;
}) {
  const { environmentId, provider, always = false, signInKey = null } = props;
  const m = useMessages();
  const instanceId = provider.instanceId;
  const target = { environmentId, input: { instanceId } };
  const authResult = useAtomValue(serverEnvironment.providerAuthState(target));
  const state = AsyncResult.getOrElse(authResult, () => null);
  const authError =
    authResult._tag === "Failure" ? m(msg("Could not read the sign-in state.")) : null;
  const installResult = useAtomValue(
    providerNeedsInstall(provider)
      ? serverEnvironment.providerInstallState(target)
      : NO_INSTALLATION_ATOM,
  );
  const installError =
    installResult._tag === "Failure" ? m(msg("Could not read the installation state.")) : null;
  // While an install runs, so the environment's next look at the provider can be told from this one.
  const [checkedDuringInstall, setCheckedDuringInstall] = useState<string | null>(null);
  const megabytes = new Intl.NumberFormat(useFormattingLocale(), {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  });
  const install = providerInstallStep(
    provider,
    AsyncResult.getOrElse(installResult, () => null),
    props.environmentLabel,
    checkedDuringInstall,
    megabytes,
    m,
  );
  if (install?.kind === "running" && checkedDuringInstall !== provider.checkedAt) {
    setCheckedDuringInstall(provider.checkedAt);
  }
  // The account chosen here, so the status can name it while OpenAI waits for it.
  const [requestedMethod, setRequestedMethod] = useState<string | null>(null);
  const canRemoveMethod = useAtomValue(
    serverEnvironment.removeProviderAuthMethod.permissionAtom(environmentId),
  );
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copiedLink, setCopiedLink] = useState<string | null>(null);
  // The environment can't tell whether such an agent is signed in, so only this says it worked.
  const [signedOutOfAgent, setSignedOutOfAgent] = useState(false);
  const [values, setValues] = useState<{
    readonly id: string;
    readonly fields: Record<string, string>;
  }>({ id: "", fields: {} });
  // The inputs keep their own text, so a sent answer is cleared by mounting them again.
  const [answers, setAnswers] = useState(0);
  const clearFields = (sent: boolean) => {
    if (!sent) return;
    setValues({ id: "", fields: {} });
    setAnswers((count) => count + 1);
  };
  const interaction = state?.interaction;
  const draftId = `${state?.flowId ?? ""}:${interaction?.id ?? ""}`;
  const fields = values.id === draftId ? values.fields : {};
  const setField = (name: string, value: string) =>
    setValues({ id: draftId, fields: { ...fields, [name]: value } });

  const active = isProviderSignInActive(state);
  const signedIn = isProviderSignedIn(provider, state);
  const discovering = authError === null && isDiscoveringSignInMethods(provider, state);
  const needsExternalSetup = signsInOutsideApp(provider, state);
  // The status line says why a provider that is missing or turned off can't sign in.
  const canSignIn =
    !active &&
    !needsExternalSetup &&
    provider.setup?.canAuthenticate !== false &&
    provider.enabled &&
    provider.installed;
  const signOutOfAgent = canSignOutOfAcpAgent(provider);
  const canSignOut =
    !active &&
    (signOutOfAgent ||
      (signedIn && (provider.auth.canLogout ?? provider.setup?.canAuthenticate) === true));
  const signOutBlocked = active ? null : providerSignOutBlocked(provider);
  const agentAction = active ? undefined : provider.auth.action;
  const documentationUrl = needsExternalSetup ? provider.setup?.documentationUrl : undefined;
  const disabled = pending || authError !== null || discovering || state === null;
  const url: string | null =
    (interaction?.type === "browser" || interaction?.type === "deviceCode"
      ? interaction.url
      : state?.authorizationUrl) ?? null;
  const linkId = `${state?.flowId ?? ""}:${url ?? ""}`;
  const copied = copiedLink === linkId;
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
    ).then(clearFields);
  };
  const openPage = async (page: string) => {
    if (!(await t3Platform().openURL(page))) {
      setError(m(msg("Could not open the sign-in page.")));
    }
  };
  const withSignInConsent = async (use: () => void | Promise<void>) => {
    const needsConsent = interaction?.type === "browser" && interaction.requiresConsent;
    if (needsConsent && !(await send({ type: "browser", action: "accept" }))) return;
    await use();
  };
  const start = (methodId?: string) => {
    setRequestedMethod(methodId ?? null);
    void run(() =>
      runAtomCommand(
        appAtomRegistry,
        serverEnvironment.startProviderAuth,
        methodId === undefined ? target : { environmentId, input: { instanceId, methodId } },
      ),
    );
  };

  const usesCredentials = providerUsesCredentials(provider);
  const signInHint = chatGptSignInHint(state, requestedMethod);
  const signInFailure = state?.phase === "failed" ? state.message : null;
  const failure =
    error ??
    authError ??
    installError ??
    (install?.kind === "offer" ? install.problem : null) ??
    signInFailure;
  const status =
    state !== null && (active || state.phase === "cancelled")
      ? signInHint === null
        ? state.message
        : m(signInHint)
      : signedOutOfAgent && !signedIn && provider.enabled
        ? m(msg("Signed out."))
        : install !== null && install.kind !== "offer" && !signedIn
          ? install.status
          : providerAccountStatus(provider, state, { discovering }, m);
  const methods = signInChoices(state?.methods ?? []);
  const footer =
    showCallback && !callbackIsCode
      ? m(msg("After signing in, paste the address of the page your browser ends on."))
      : install?.kind === "offer"
        ? install.note
        : chatGptSignOutWarning(state) !== null
          ? m(CHATGPT_SIGN_OUT_HINT)
          : canSignIn && savedChatGptAccounts(methods).length > 0
            ? m(CHATGPT_ACCOUNT_HINT)
            : signInKey?.footer;
  const { name, program } = providerNames(provider);
  const email = signedIn && !active ? provider.auth.email?.trim() : undefined;
  const removeMethod = async (method: ProviderAuthMethod) => {
    const confirmed = await confirm({
      title: m(msg("Remove this incomplete connection?")),
      message: m(
        msg`${{ connection: method.name }} is removed from ${{ environment: props.environmentLabel }}. You can sign in with that account again.`,
      ),
      confirmText: m(msg("Remove")),
      destructive: true,
    });
    if (!confirmed) return;
    await run(() =>
      runAtomCommand(appAtomRegistry, serverEnvironment.removeProviderAuthMethod, {
        environmentId,
        input: { instanceId, methodId: method.id },
      }),
    );
  };
  const signOut = async () => {
    if (signOutBlocked !== null) {
      await showAlert(m(msg("Can't sign out")), m(signOutBlocked));
      return;
    }
    const warning = m(
      msg`Running threads sharing this sign-in on ${{ environment: props.environmentLabel }} will stop. Thread history is kept.`,
    );
    const note = providerSignOutNote(provider, props.environmentLabel);
    const choice = await showAlert(
      m(msg("Sign out?")),
      note === null ? warning : `${warning}\n\n${m(note)}`,
      [
        { title: m(msg("Cancel")), style: "cancel" },
        { title: m(msg("Sign out")), style: "destructive" },
      ],
    );
    if (choice !== 1) return;
    const done = await run(() =>
      signOutOfAgent
        ? runAtomCommand(appAtomRegistry, serverEnvironment.logoutAcpRegistry, target)
        : runAtomCommand(appAtomRegistry, serverEnvironment.logoutProviderAuth, target),
    );
    if (done && signOutOfAgent) setSignedOutOfAgent(true);
  };

  const openAgentPage = async ({ elicitationId, message, url: page }: AcpRegistryUrlAuthAction) => {
    // The agent chose the page, so its address is shown before it opens.
    const choice = await showAlert(m(msg("Continue authentication")), `${message}\n\n${page}`, [
      { title: m(msg("Cancel")), style: "cancel" },
      { title: m(msg({ context: "verb, opens a link" })`Open`) },
    ]);
    if (choice !== 1) return;
    let accepted = false;
    const sent = await run(async () => {
      const result = await runAtomCommand(
        appAtomRegistry,
        serverEnvironment.acceptAcpRegistryUrlAuth,
        { environmentId, input: { instanceId, elicitationId } },
      );
      accepted = result._tag === "Success" && result.value.accepted;
      return result;
    });
    if (!sent) return;
    if (accepted) await openPage(page);
    else setError(m(msg("The authentication request expired.")));
  };
  const removableMethods = canRemoveMethod ? methods.filter(({ canRemove }) => canRemove) : [];
  const methodItems = (group: string): EllipsisMenuItem[] =>
    methods.map(({ id, name: title }) => ({ id: `method:${id}`, title, group, disabled }));
  const removeItems: EllipsisMenuItem[] = removableMethods.map(({ id, name: title }) => ({
    id: `remove:${id}`,
    title,
    group: m(msg("Remove incomplete connection")),
    destructive: true,
    disabled,
  }));
  const accountItems: EllipsisMenuItem[] = [
    ...removeItems,
    ...(documentationUrl
      ? [{ id: "docs", title: m(msg("Docs")), systemImage: "arrow.up.right" }]
      : []),
    ...(!canSignIn
      ? []
      : methods.length > 1
        ? methodItems(m(msg("Switch account")))
        : [
            {
              id: "change",
              title: m(msg("Switch account")),
              systemImage: "person.crop.circle",
              disabled,
            },
          ]),
    ...(canSignOut || signOutBlocked !== null
      ? [
          {
            id: "signOut",
            title: m(msg("Sign out")),
            systemImage: "rectangle.portrait.and.arrow.right",
            destructive: true,
            disabled: signOutOfAgent ? pending : disabled,
          },
        ]
      : []),
  ];
  const selectItem = (id: string) => {
    if (id === "signOut") void signOut();
    else if (id === "docs") openUrl(documentationUrl!);
    else if (id === "change") start();
    else if (id.startsWith("method:")) start(id.slice("method:".length));
    else {
      const method = removableMethods.find((entry) => `remove:${entry.id}` === id);
      if (method !== undefined) void removeMethod(method);
    }
  };
  const trailing = pending ? (
    <View layout={{ width: 44, height: 44, alignItems: "center", justifyContent: "center" }}>
      <ActivityIndicator />
    </View>
  ) : install?.kind === "offer" && !active ? (
    <RowButton
      primary
      label={
        install.retry
          ? m(msg({ context: "verb, installs again after it failed" })`Retry`)
          : m(msg({ context: "verb, installs a provider's program" })`Install`)
      }
      disabled={installError !== null}
      onPress={() =>
        void run(() =>
          runAtomCommand(appAtomRegistry, serverEnvironment.startProviderInstall, target),
        )
      }
    />
  ) : install?.kind === "running" && install.operationId !== null ? (
    <RowButton
      label={m(msg("Cancel"))}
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
  ) : documentationUrl && !signOutOfAgent ? (
    <RowButton label={m(msg("Docs"))} onPress={() => openUrl(documentationUrl)} />
  ) : active && state?.flowId ? (
    <RowButton
      label={m(msg("Cancel"))}
      disabled={disabled}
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
  ) : (signedIn || signOutOfAgent) && !active && accountItems.length > 0 ? (
    <EllipsisMenu
      pill
      accessibilityTitle={m(msg`${{ provider: name }} account options`)}
      items={accountItems}
      onSelect={selectItem}
    />
  ) : canSignIn && !signedIn ? (
    <View>
      <RowButton
        primary
        label={usesCredentials ? m(msg("Connect")) : m(msg("Sign in"))}
        disabled={disabled}
        onPress={() => start()}
      />
      {methods.length > 1 && !disabled ? (
        <MenuOverlay
          accessibilityTitle={m(msg`Sign in to ${{ provider: name }}`)}
          items={[...methodItems(m(msg("Sign in with"))), ...removeItems].map((item) => ({
            group: "",
            ...item,
            on: false,
          }))}
          onSelect={selectItem}
        />
      ) : null}
    </View>
  ) : null;
  // The sign-in menu lists them itself, and so does the signed-in one.
  const removeMenu =
    pending ||
    active ||
    signedIn ||
    signOutOfAgent ||
    removeItems.length === 0 ||
    (canSignIn && methods.length > 1) ? null : (
      <EllipsisMenu
        pill
        accessibilityTitle={m(msg`${{ provider: name }} account options`)}
        items={removeItems}
        onSelect={selectItem}
      />
    );

  if (
    !always &&
    failure === null &&
    install === null &&
    !agentAction &&
    !canSignOut &&
    !providerAccountHasContent(provider, state)
  ) {
    return signInKey === null ? null : (
      <ProviderSignInKeySection signInKey={signInKey} title={props.title} />
    );
  }
  const fieldKey = (field: string) => `${draftId}:${answers}:${field}`;

  return (
    <GroupedSection
      title={props.title ?? m(msg("Account"))}
      separated
      {...(footer === undefined ? {} : { footer })}
    >
      <ProviderAccountSummary
        key={`summary:${email ?? ""}`}
        provider={provider}
        name={always ? name : null}
        program={name === program ? null : program}
        status={status}
        email={email}
        trailing={
          removeMenu === null ? (
            trailing
          ) : (
            <View layout={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              {trailing}
              {removeMenu}
            </View>
          )
        }
      />
      {failure === null ? null : (
        <ProblemRow
          key="problem"
          title={
            install?.kind === "offer"
              ? m(msg("Installation failed"))
              : signInFailure === null || error !== null
                ? m(msg("Something went wrong"))
                : m(msg("Sign-in failed"))
          }
          reason={failure}
        />
      )}
      {install?.kind === "running" && install.percent !== null ? (
        <InstallProgress key="progress" percent={install.percent} />
      ) : null}
      {agentAction ? (
        <ActionRow
          key="continue-agent"
          icon="globe"
          title={m(msg("Continue authentication"))}
          disabled={pending}
          onPress={() => void openAgentPage(agentAction)}
        />
      ) : null}
      {url === null ? null : (
        <ActionRow
          key="open"
          icon="globe"
          title={m(msg("Open sign-in page"))}
          disabled={disabled}
          onPress={() => void withSignInConsent(() => openPage(url))}
        />
      )}
      {url === null ? null : (
        <ActionRow
          key="copy"
          icon={copied ? "checkmark" : "doc.on.doc"}
          title={copied ? m(msg("Copied")) : m(msg("Copy link"))}
          disabled={disabled}
          onPress={() =>
            void withSignInConsent(() => {
              copyText(url);
              setCopiedLink(linkId);
            })
          }
        />
      )}
      {interaction?.type === "deviceCode" ? (
        <TextBlock
          key="device-code"
          lines={[m(msg`Enter code ${{ code: interaction.userCode }} on the sign-in page.`)]}
        />
      ) : null}
      {interaction?.type === "terminal"
        ? [
            <TextBlock
              key="output"
              lines={[interaction.output.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")]}
            />,
            <FieldRow
              key={fieldKey("input")}
              placeholder={m(msg("Terminal response"))}
              defaultValue={fields.input ?? ""}
              secret
              disabled={disabled}
              onChange={(text) => setField("input", text)}
            />,
            <ActionRow
              key="send"
              icon="arrow.up"
              title={m(msg("Send response"))}
              disabled={disabled}
              onPress={() =>
                void send({ type: "terminal", data: `${fields.input ?? ""}\r` }).then(clearFields)
              }
            />,
          ]
        : null}
      {interaction?.type === "credentials"
        ? [
            ...interaction.fields.map((entry) => (
              <FieldRow
                key={fieldKey(entry.name)}
                label={entry.label}
                defaultValue={fields[entry.name] ?? ""}
                verbatim
                secret={entry.secret}
                disabled={disabled}
                onChange={(text) => setField(entry.name, text)}
              />
            )),
            <ActionRow
              key="connect"
              icon="person.crop.circle"
              title={m(msg("Connect"))}
              disabled={disabled}
              onPress={() => void send({ type: "credentials", values: fields }).then(clearFields)}
            />,
          ]
        : null}
      {interaction?.type === "plaintextStorage"
        ? [
            <TextBlock
              key="question"
              lines={[m(plaintextStorageQuestion(name, props.environmentLabel))]}
            />,
            <ActionRow
              key="allow"
              icon="doc.text"
              title={m(msg("Save without encryption"))}
              disabled={disabled}
              onPress={() => void send({ type: "plaintextStorage", allow: true })}
            />,
            <ActionRow
              key="decline"
              icon="xmark"
              title={m(msg("Don't save"))}
              disabled={disabled}
              onPress={() => void send({ type: "plaintextStorage", allow: false })}
            />,
          ]
        : null}
      {showCallback
        ? [
            <FieldRow
              key={fieldKey("callback")}
              placeholder={
                callbackIsCode ? m(msg("Paste the code")) : m(msg("Final localhost URL"))
              }
              defaultValue={fields.callback ?? ""}
              verbatim
              secret={callbackIsCode}
              disabled={disabled}
              onChange={(text) => setField("callback", text)}
            />,
            <ActionRow
              key="continue"
              icon="arrow.right"
              title={m(msg("Continue"))}
              disabled={disabled || !fields.callback?.trim()}
              onPress={() => complete(fields.callback)}
            />,
          ]
        : null}
      {active ? null : signInKey?.row}
    </GroupedSection>
  );
}

/** The Account section of a provider that has only a key. */
export function ProviderSignInKeySection(props: {
  readonly signInKey: ProviderSignInKeyRow;
  readonly title?: string | undefined;
}) {
  const m = useMessages();
  const { row, footer } = props.signInKey;
  return (
    <GroupedSection
      title={props.title ?? m(msg("Account"))}
      {...(footer === undefined ? {} : { footer })}
    >
      {row}
    </GroupedSection>
  );
}

export function InstallProgress({ percent }: { readonly percent: number }) {
  const theme = useTheme();
  return (
    <View layout={{ paddingLeft: 18, paddingRight: 18, paddingTop: 14, paddingBottom: 14 }}>
      <View
        layout={{ height: 4, flexDirection: "row" }}
        style={{ background: theme.border, cornerRadius: 2 }}
      >
        <View
          layout={{ width: `${percent}%`, height: 4 }}
          style={{ background: theme.primary, cornerRadius: 2 }}
        />
      </View>
    </View>
  );
}

/** apps/mobile's account row: what the account is, and the one button for what it needs next. */
function ProviderAccountSummary(props: {
  readonly provider: ServerProvider;
  /** Null where the page is about this provider, and so says its name. */
  readonly name: string | null;
  /** What it runs, when its own name doesn't say. */
  readonly program: string | null;
  readonly status: string | null | undefined;
  /** Masked until tapped. */
  readonly email: string | undefined;
  readonly trailing: ReactNode;
}) {
  const m = useMessages();
  const theme = useTheme();
  const [revealed, setRevealed] = useState(false);
  const says = props.email
    ? m(msg`Signed in as ${{ email: revealed ? props.email : "••••••@••••••" }}`)
    : props.status;
  const under =
    props.name === null ? props.program : [props.program, says].filter(Boolean).join(" · ");
  const content = (
    <>
      <ProviderIcon driver={props.provider.driver} iconUrl={props.provider.iconUrl} size={22} />
      <View layout={{ flex: 1, gap: 4 }}>
        <Text fontSize={17} color={theme.foreground} numberOfLines={props.name === null ? 2 : 1}>
          {props.name ?? says ?? ""}
        </Text>
        {under ? (
          <Text
            fontSize={14}
            color={theme.secondary}
            numberOfLines={props.email ? 1 : 2}
            lineHeight={19}
          >
            {under}
          </Text>
        ) : null}
      </View>
    </>
  );
  return (
    <View
      layout={{
        flexDirection: "row",
        alignItems: "center",
        gap: 12,
        minHeight: 64,
        paddingLeft: 18,
        paddingRight: 18,
        paddingTop: 10,
        paddingBottom: 10,
      }}
    >
      {props.email ? (
        <Pressable onPress={() => setRevealed((value) => !value)} layout={ACCOUNT_SUMMARY_LAYOUT}>
          {content}
        </Pressable>
      ) : (
        <View layout={ACCOUNT_SUMMARY_LAYOUT}>{content}</View>
      )}
      {props.trailing ? <View layout={{ flexShrink: 0 }}>{props.trailing}</View> : null}
    </View>
  );
}

const ACCOUNT_SUMMARY_LAYOUT = {
  flex: 1,
  flexDirection: "row",
  alignItems: "center",
  gap: 12,
} as const;

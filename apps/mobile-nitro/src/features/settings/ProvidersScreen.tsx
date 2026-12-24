import { useAtomValue } from "@effect/atom-react";
import {
  CHATGPT_ACCOUNT_HINT,
  CHATGPT_SIGN_OUT_HINT,
  chatGptSignInHint,
  chatGptSignOutWarning,
  isChatGptMethod,
  OTHER_CHATGPT_ACCOUNT_METHOD,
  savedChatGptAccounts,
  signInChoices,
} from "@t3tools/client-runtime/chatgpt-accounts";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { isProviderCheckPending } from "@t3tools/client-runtime/state/provider-instance-display";
import { newProviderEnvironments, newProviderOptions } from "@t3tools/client-runtime/new-provider";
import {
  type ProviderAccountRow,
  providerCellKey,
  providerRowNote,
  providersReadOnlyNote,
} from "@t3tools/client-runtime/providers-matrix";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import {
  providerInstallStep,
  providerNeedsInstall,
} from "@t3tools/client-runtime/provider-install";
import { PROVIDER_DISPLAY_NAMES } from "@t3tools/contracts/model";
import type {
  ProviderAuthMethod,
  ProviderAuthResponse,
  ProviderInstallState,
} from "@t3tools/contracts/providerSetup";
import type { ServerProvider } from "@t3tools/contracts/server";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { useState } from "react";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useFormattingLocale, useMessages } from "../../i18n/messages.ts";
import { openUrl } from "../../platform/native.ts";

import type { SettingsRoutes } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { confirm, showAlert } from "../../ui/uikit.ts";
import { ProviderIcon } from "../modelPicker/ProviderIcon.tsx";
import { startAddProvider } from "./addProviderEditor.ts";
import { ActionRow, FieldRow, Note, SettingsPage, TextBlock } from "./controls.tsx";
import { EnvironmentMatrix, MatrixListRow } from "./EnvironmentMatrix.tsx";
import { useSettingsEnvironmentMenu, useSettingsScopeFilter } from "./EnvironmentPicker.tsx";
import { ProblemRow } from "./ProblemRow.tsx";
import { useProviderAccounts } from "./providers.ts";
import { UpdateAllProviders } from "./UpdateAllProviders.tsx";
import { UsageSourcesSection } from "./UsageSourceScreens.tsx";

/** apps/mobile's Settings → Providers: every account once, with its state on each environment. */
export function ProvidersScreen() {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const environmentMenu = useSettingsEnvironmentMenu();
  const { scopeConfigPending } = useSettingsScopeFilter();
  const { environments, online, rows, projectSelected } = useProviderAccounts();
  const { featured, more, agents } = newProviderOptions(
    newProviderEnvironments(online, projectSelected),
  );
  const readOnly = providersReadOnlyNote(online);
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
      <NavigationBar
        itemStyle="standard"
        title={{ text: m(msg("Providers")) }}
        {...(environmentMenu.filters === null ? {} : { filters: environmentMenu.filters })}
      />
      <SettingsPage lazy>
        {online.length === 0 || projectSelected ? null : (
          <UpdateAllProviders key="update-all" environments={online} />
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
            note={(row) => providerRowNote(row, online, m)}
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
        {online.length === 0 || projectSelected ? null : (
          <UsageSourcesSection key="usage" environments={environments} online={online} />
        )}
      </SettingsPage>
    </>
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
  readonly provider: ServerProvider;
}) {
  const { environmentId, provider } = props;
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
  const [consented, setConsented] = useState<string | null>(null);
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
    ).then(clearFields);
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

  const signInHint = chatGptSignInHint(state, requestedMethod);
  const signInFailure = state?.phase === "failed" ? state.message : null;
  const failure =
    error ??
    authError ??
    installError ??
    (install?.kind === "offer" ? install.problem : null) ??
    signInFailure;
  const status =
    active || state?.phase === "cancelled"
      ? signInHint === null
        ? state.message
        : m(signInHint)
      : !provider.enabled
        ? m(msg("Turned off"))
        : signedIn
          ? m(msg("Signed in"))
          : discovering
            ? m(msg("Discovering sign-in methods…"))
            : needsExternalSetup
              ? m(msg`Sign in outside ${{ product: "T3 Code" }}`)
              : install !== null && install.kind !== "offer"
                ? install.status
                : isProviderCheckPending(provider)
                  ? m(msg("Checking…"))
                  : !provider.installed
                    ? m(msg("Not installed"))
                    : m(msg("Not signed in"));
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
            : undefined;
  const providerName = PROVIDER_DISPLAY_NAMES[provider.driver] ?? provider.driver;
  const name = provider.displayName ?? providerName;
  const email = signedIn && !active && provider.enabled ? provider.auth.email?.trim() : undefined;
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
        name={name}
        status={
          name === providerName || provider.driver === "acpRegistry"
            ? status
            : [providerName, status].filter(Boolean).join(" · ")
        }
        email={email}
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
      {install?.kind === "offer" && !active ? (
        <ActionRow
          key="install"
          icon="arrow.down.circle"
          title={
            install.retry
              ? m(msg`Retry installing ${{ provider: providerName }}`)
              : m(msg`Install ${{ provider: providerName }}`)
          }
          busy={pending}
          disabled={installError !== null}
          onPress={() =>
            void run(() =>
              runAtomCommand(appAtomRegistry, serverEnvironment.startProviderInstall, target),
            )
          }
        />
      ) : null}
      {install?.kind === "running" && install.operationId !== null ? (
        <ActionRow
          key="cancel-install"
          icon="xmark.circle"
          title={m(msg`Cancel installing ${{ provider: providerName }}`)}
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
      ) : null}
      {needsExternalSetup && provider.setup?.documentationUrl ? (
        <ActionRow
          key="docs"
          icon="arrow.up.right"
          title={m(msg("Docs"))}
          onPress={() => openUrl(provider.setup!.documentationUrl!)}
        />
      ) : null}
      {interaction?.type === "deviceCode" ? (
        <TextBlock
          key="device-code"
          lines={[m(msg`Enter code ${{ code: interaction.userCode }} on the sign-in page.`)]}
        />
      ) : null}
      {url !== null && !needsConsent ? (
        <ActionRow
          key="open"
          icon="globe"
          title={m(msg("Open sign-in page"))}
          onPress={() => openUrl(url)}
        />
      ) : null}
      {needsConsent ? (
        <ActionRow
          key="consent"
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
              signedIn && method.id !== OTHER_CHATGPT_ACCOUNT_METHOD
                ? m(msg`Change account: ${{ method: method.name }}`)
                : // ChatGPT's say what they do, such as "Use a different ChatGPT account".
                  isChatGptMethod(method)
                  ? method.name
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
      {canRemoveMethod && !active
        ? methods
            .filter((method) => method.canRemove)
            .map((method) => (
              <ActionRow
                key={`remove:${method.id}`}
                icon="trash"
                title={m(msg`Remove incomplete connection: ${{ method: method.name }}`)}
                destructive
                disabled={disabled}
                onPress={() => void removeMethod(method)}
              />
            ))
        : null}
      {canSignOut ? (
        <ActionRow
          icon="rectangle.portrait.and.arrow.right"
          title={m(msg("Sign out"))}
          destructive
          disabled={disabled}
          onPress={() => void signOut()}
        />
      ) : null}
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
        <Text fontSize={14} color={theme.secondary} numberOfLines={1} lineHeight={19}>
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

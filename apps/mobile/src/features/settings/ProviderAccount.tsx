import { canSignOutOfAcpAgent } from "@t3tools/client-runtime/acp-sessions";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  CHATGPT_ACCOUNT_HINT,
  CHATGPT_SIGN_OUT_HINT,
  chatGptSignInHint,
  chatGptSignOutWarning,
  savedChatGptAccounts,
  signInChoices,
} from "@t3tools/client-runtime/chatgpt-accounts";
import {
  canProviderAuthenticate,
  isDiscoveringSignInMethods,
  isProviderSignedIn,
  isProviderSignInActive,
  plaintextStorageQuestion,
  providerAccountHasContent,
  providerAccountStatus,
  providerNames,
  type ProviderSignInError,
  providerSignInErrorApplies,
  providerSignOutBlocked,
  providerSignOutNote,
  providerUsesCredentials,
  signsInOutsideApp,
} from "@t3tools/client-runtime/provider-sign-in";
import { useMessages, T, useGT, Var } from "gt-react-native";
import * as Dialog from "../../components/ui/Dialog";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  providerInstallStep,
  providerNeedsInstall,
} from "@t3tools/client-runtime/provider-install";
import type { AcpRegistryUrlAuthAction } from "@t3tools/contracts/acpRegistry";
import type { ProviderAuthResponse } from "@t3tools/contracts/providerSetup";
import type { ServerProvider } from "@t3tools/contracts/server";
import { useAtomValue } from "@effect/atom-react";
import { useRef, useState } from "react";
import { Pressable, ScrollView, useWindowDimensions, View } from "react-native";
import { tryCopyTextWithHaptic } from "../../lib/copyTextWithHaptic";
import { tryOpenExternalUrl } from "../../lib/openExternalUrl";
import type { MenuAction } from "@react-native-menu/menu";
import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { ProviderIcon } from "../../components/ProviderIcon";
import { AppText as Text } from "../../components/ui/AppText";
import { ControlPill } from "../../components/ui/ControlPill";
import { ListInputRow } from "../../components/ui/ListInputRow";
import { Menu } from "../../components/ui/Menu";
import { Progress } from "../../components/ui/Progress";
import { useFormattingLocale } from "../../i18n/formattingLocale";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { ListActionRow as SettingsActionRow } from "../../components/ui/ListActionRow";
import { ProblemRow } from "./components/ProblemRow";
import { SettingsSection } from "./components/SettingsSection";
import type { ProviderSignInKeyRow } from "./ProviderFields";
import { type SettingsTarget } from "./settings-environment-filter";

export function ProviderAccount({
  environment,
  provider,
  title,
  always = false,
  signInKey = null,
}: {
  readonly environment: Pick<SettingsTarget, "environmentId" | "label">;
  /** Replaces "Account", such as where several environments each have one. */
  readonly title?: string | undefined;
  /** Kept without anything to say or do, where the page would otherwise be empty. */
  readonly always?: boolean;
  readonly signInKey?: ProviderSignInKeyRow | null;
  readonly provider: ServerProvider;
}) {
  const m = useMessages();
  const gt = useGT();
  const environmentId = environment.environmentId;
  const instanceId = provider.instanceId;
  const target = { environmentId, input: { instanceId } };
  const auth = useEnvironmentQuery(serverEnvironment.providerAuthState(target));
  const installation = useEnvironmentQuery(
    providerNeedsInstall(provider) ? serverEnvironment.providerInstallState(target) : null,
  );
  // While an install runs, so the environment's next look at the provider can be told from this one.
  const [checkedDuringInstall, setCheckedDuringInstall] = useState<string | null>(null);
  const megabytes = new Intl.NumberFormat(useFormattingLocale(), {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  });
  const install = providerInstallStep(
    provider,
    installation.data,
    environment.label,
    checkedDuringInstall,
    megabytes,
    m,
  );
  if (install?.kind === "running" && checkedDuringInstall !== provider.checkedAt) {
    setCheckedDuringInstall(provider.checkedAt);
  }
  const options = { reportFailure: false, reportDefect: false };
  const start = useAtomCommand(serverEnvironment.startProviderAuth, options);
  const respond = useAtomCommand(serverEnvironment.respondProviderAuth, options);
  const complete = useAtomCommand(serverEnvironment.completeProviderAuth, options);
  const cancel = useAtomCommand(serverEnvironment.cancelProviderAuth, options);
  const startInstall = useAtomCommand(serverEnvironment.startProviderInstall, options);
  const cancelInstall = useAtomCommand(serverEnvironment.cancelProviderInstall, options);
  const logout = useAtomCommand(serverEnvironment.logoutProviderAuth, options);
  const logoutAgent = useAtomCommand(serverEnvironment.logoutAcpRegistry, options);
  const acceptAgentUrl = useAtomCommand(serverEnvironment.acceptAcpRegistryUrlAuth, options);
  const removeMethod = useAtomCommand(serverEnvironment.removeProviderAuthMethod, options);
  const canRemoveMethod = useAtomValue(
    serverEnvironment.removeProviderAuthMethod.permissionAtom(environmentId),
  );
  // Matches ListRowLayout: large text stacks the action below instead of squeezing the status.
  const stacked = useWindowDimensions().fontScale >= 1.5;
  const [pending, setPending] = useState(false);
  const pendingRef = useRef(false);
  const [accountError, setAccountError] = useState<
    (ProviderSignInError & { readonly linkId?: string | undefined }) | null
  >(null);
  // The account chosen here, so the status can name it while OpenAI waits for it.
  const [requestedMethod, setRequestedMethod] = useState<string | null>(null);
  // The environment can't tell whether such an agent is signed in, so only this says it worked.
  const [signedOutOfAgent, setSignedOutOfAgent] = useState(false);
  const [draft, setDraft] = useState({ id: "", values: {} as Record<string, string> });
  const state = auth.data;
  const interaction = state?.interaction;
  const draftId = `${state?.flowId ?? ""}:${interaction?.id ?? ""}`;
  const values = draft.id === draftId ? draft.values : {};
  const active = isProviderSignInActive(state);
  const signedIn = isProviderSignedIn(provider, state);
  const isDiscovering = auth.error === null && isDiscoveringSignInMethods(provider, state);
  const needsExternalSetup = signsInOutsideApp(provider, state);
  const error =
    accountError !== null &&
    (accountError.linkId
      ? state?.phase === "waiting" && accountError.linkId === draftId
      : providerSignInErrorApplies(accountError, state, signedIn))
      ? accountError.message
      : null;
  const url =
    interaction?.type === "browser" || interaction?.type === "deviceCode"
      ? interaction.url
      : state?.authorizationUrl;
  const disabled = pending || auth.error !== null || isDiscovering;
  function setError(message: string | null, linkId?: string) {
    setAccountError(message === null ? null : { message, signedIn, from: state, linkId });
  }
  function settleLinkAction(succeeded: boolean, message: string) {
    if (succeeded) setAccountError((current) => (current?.linkId ? null : current));
    else setError(message, draftId);
  }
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
  const changeValue = (name: string) => (value: string) =>
    setDraft({
      id: draftId,
      values: {
        ...values,
        [name]: value.slice(0, interaction?.type === "terminal" ? 4_095 : 16_384),
      },
    });
  const clearDraft = (sent: boolean) => {
    if (sent) setDraft({ id: "", values: {} });
  };
  const { name, program } = providerNames(provider);
  const email = signedIn && !active ? provider.auth.email?.trim() : undefined;
  const methods = signInChoices(state?.methods ?? []);
  const hasSavedAccounts = savedChatGptAccounts(methods).length > 0;
  // The status line says why a provider that is missing or turned off can't sign in.
  const canSignIn =
    !active &&
    !needsExternalSetup &&
    canProviderAuthenticate(provider, state) &&
    provider.enabled &&
    provider.installed;
  const signInDisabled = disabled || state === null;
  const signOutOfAgent = canSignOutOfAcpAgent(provider);
  const canSignOut =
    !active &&
    (signOutOfAgent || (signedIn && (provider.auth.canLogout ?? provider.setup?.canAuthenticate)));
  const signOutBlocked = active ? null : providerSignOutBlocked(provider);
  const agentAction = active ? undefined : provider.auth.action;
  const documentationUrl = needsExternalSetup ? provider.setup?.documentationUrl : undefined;
  const showCallback =
    Boolean(url) && (interaction?.type === "browser" ? interaction.acceptsCallback : !interaction);
  const usesCredentials = providerUsesCredentials(provider);
  const signInHint = chatGptSignInHint(state, requestedMethod);
  const signInFailure = state?.phase === "failed" ? state.message : null;
  const failure =
    error ??
    auth.error ??
    installation.error ??
    (install?.kind === "offer" ? install.problem : null) ??
    signInFailure;
  const status =
    state !== null && (active || state.phase === "cancelled")
      ? signInHint === null
        ? state.message
        : m(signInHint)
      : signedOutOfAgent && !signedIn && provider.enabled
        ? gt`Signed out.`
        : install !== null && install.kind !== "offer" && !signedIn
          ? install.status
          : providerAccountStatus(provider, state, { discovering: isDiscovering }, m);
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
  function startSignIn(methodId?: string) {
    setRequestedMethod(methodId ?? null);
    void run(() => start(methodId ? { environmentId, input: { instanceId, methodId } } : target));
  }
  function signOut() {
    if (signOutBlocked !== null) {
      Dialog.alert(gt`Can't sign out`, m(signOutBlocked));
      return;
    }
    const warning = gt`Running threads sharing this sign-in on ${{ environment: environment.label }} will stop. Thread history is kept.`;
    const note = providerSignOutNote(provider, environment.label);
    Dialog.alert(gt`Sign out?`, note === null ? warning : `${warning}\n\n${m(note)}`, [
      { text: gt`Cancel`, style: "cancel" },
      {
        text: gt`Sign out`,
        style: "destructive",
        onPress: () => {
          void run(() => (signOutOfAgent ? logoutAgent(target) : logout(target))).then((done) => {
            if (done && signOutOfAgent) setSignedOutOfAgent(true);
          });
        },
      },
    ]);
  }
  function openDocs(url: string) {
    void tryOpenExternalUrl(url).then((opened) => {
      if (!opened) setError(gt`Could not open the provider docs.`);
    });
  }
  async function openAgentPage({ elicitationId, url: page }: AcpRegistryUrlAuthAction) {
    let accepted = false;
    const sent = await run(async () => {
      const result = await acceptAgentUrl({ environmentId, input: { instanceId, elicitationId } });
      accepted = result._tag === "Success" && result.value.accepted;
      return result;
    });
    if (!sent) return;
    if (!accepted) setError(gt`The authentication request expired.`);
    else if (!(await tryOpenExternalUrl(page, "provider-auth"))) {
      setError(gt`Could not open the sign-in page.`);
    }
  }
  /** The agent chose the page, so its address is shown before it opens. */
  function continueAuthentication(action: AcpRegistryUrlAuthAction) {
    Dialog.alert(gt`Continue authentication`, `${action.message}\n\n${action.url}`, [
      { text: gt`Cancel`, style: "cancel" },
      {
        text: gt({ context: "verb, opens a link" })`Open`,
        onPress: () => void openAgentPage(action),
      },
    ]);
  }
  function onMenuAction(id: string) {
    if (id === "signOut") signOut();
    else if (id === "docs" && documentationUrl) openDocs(documentationUrl);
    // iOS keeps a disabled submenu's children selectable, so sign-in guards here too.
    else if (signInDisabled) return;
    else if (id.startsWith("remove:")) {
      if (active || !canRemoveMethod) return;
      const method = removableMethods.find((entry) => `remove:${entry.id}` === id);
      if (method === undefined) return;
      void Dialog.confirm({
        title: gt`Remove this incomplete connection?`,
        message: gt`${{ connection: method.name }} is removed from ${{ environment: environment.label }}. You can sign in with that account again.`,
        confirmText: gt`Remove`,
        destructive: true,
        onConfirm: () =>
          void run(() =>
            removeMethod({ environmentId, input: { instanceId, methodId: method.id } }),
          ),
      });
    } else if (id.startsWith("method:")) startSignIn(id.slice("method:".length));
    else if (id === "change") startSignIn();
  }
  const accountActions: MenuAction[] = [
    ...removeActions,
    ...(documentationUrl ? [{ id: "docs", title: gt`Docs`, image: "arrow.up.right" }] : []),
    ...(canSignIn
      ? [
          {
            id: "change",
            title: gt`Switch account`,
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
    ...(canSignOut || signOutBlocked !== null
      ? [
          {
            id: "signOut",
            title: gt`Sign out`,
            image: "rectangle.portrait.and.arrow.right",
            attributes: {
              destructive: true,
              disabled: signOutOfAgent ? pending : disabled || state === null,
            },
          },
        ]
      : []),
  ];
  const trailing = pending ? (
    <View className="h-11 w-11 items-center justify-center">
      <AppActivityIndicator colorClassName="accent-icon" />
    </View>
  ) : install?.kind === "offer" && !active ? (
    <ControlPill
      variant="primary"
      label={
        install.retry
          ? gt({ context: "verb, installs again after it failed" })`Retry`
          : gt({ context: "verb, installs a provider's program" })`Install`
      }
      accessibilityLabel={gt`Install ${{ provider: program }} on ${{ environment: environment.label }}`}
      disabled={installation.error !== null}
      onPress={() => void run(() => startInstall(target))}
    />
  ) : install?.kind === "running" && install.operationId !== null ? (
    <ControlPill
      variant="pill"
      label={gt`Cancel`}
      accessibilityLabel={gt`Cancel installing ${{ provider: program }}`}
      onPress={() => {
        const operationId = install.operationId!;
        void run(() => cancelInstall({ environmentId, input: { instanceId, operationId } }));
      }}
    />
  ) : documentationUrl && !signOutOfAgent ? (
    <ControlPill variant="pill" label={gt`Docs`} onPress={() => openDocs(documentationUrl)} />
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
  ) : (signedIn || signOutOfAgent) && !active && accountActions.length > 0 ? (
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
  ) : canSignIn && !signedIn && methodActions.length > 1 && !signInDisabled ? (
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
    </Menu>
  ) : canSignIn && !signedIn ? (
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
    />
  ) : null;
  // The sign-in menu lists them itself, and so does the signed-in one.
  const removeMenu =
    pending ||
    active ||
    signedIn ||
    signOutOfAgent ||
    removeActions.length === 0 ||
    (canSignIn && methodActions.length > 1) ? null : (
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
      <SettingsSection title={title ?? gt`Account`} footer={signInKey.footer}>
        {signInKey.row}
      </SettingsSection>
    );
  }
  return (
    <SettingsSection
      title={title ?? gt`Account`}
      separated
      footer={
        showCallback && !callbackIsCode
          ? gt`After signing in, paste the address of the page your browser ends on.`
          : install?.kind === "offer"
            ? install.note
            : chatGptSignOutWarning(state) !== null
              ? m(CHATGPT_SIGN_OUT_HINT)
              : hasSavedAccounts && canSignIn
                ? m(CHATGPT_ACCOUNT_HINT)
                : signInKey?.footer
      }
    >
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
            name={always ? name : null}
            program={name === program ? null : program}
            status={status}
            email={email}
          />
        </View>
        {removeMenu === null ? (
          trailing
        ) : (
          <View className="flex-row items-center gap-2">
            {trailing}
            {removeMenu}
          </View>
        )}
      </View>
      {failure === null ? null : (
        <ProblemRow
          key="problem"
          title={
            install?.kind === "offer"
              ? gt`Installation failed`
              : signInFailure === null ||
                  error !== null ||
                  // A refused sign-out: a failed sign-in keeps its flow id.
                  (signedIn && state?.flowId === null)
                ? gt`Something went wrong`
                : gt`Sign-in failed`
          }
          reason={failure}
        />
      )}
      {install?.kind === "running" ? (
        <Progress
          className="px-4 py-3"
          percent={install.percent ?? undefined}
          label={gt`Installing ${{ provider: program }}`}
        />
      ) : null}
      {agentAction ? (
        <SettingsActionRow
          icon="globe"
          label={gt`Continue authentication`}
          disabled={pending}
          onPress={() => continueAuthentication(agentAction)}
        />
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
              settleLinkAction(
                await tryOpenExternalUrl(url, "provider-auth"),
                gt`Could not open the sign-in page.`,
              );
            })().catch(() => settleLinkAction(false, gt`Could not open the sign-in page.`));
          }}
        />
      ) : null}
      {interaction?.type === "deviceCode"
        ? [
            <Text key="device-code" selectable className="px-4 py-3 text-foreground">
              <T>
                Enter code <Var>{interaction.userCode}</Var> on the sign-in page.
              </T>
            </Text>,
            <SettingsActionRow
              key="copy-code"
              icon="doc.on.doc"
              label={gt`Copy code`}
              disabled={disabled}
              onPress={() => {
                void tryCopyTextWithHaptic(interaction.userCode, { target: "sign-in code" }).then(
                  (copied) => settleLinkAction(copied, gt`Could not copy`),
                );
              }}
            />,
          ]
        : null}
      {interaction?.type === "terminal"
        ? [
            <ScrollView key="output" className="max-h-64 px-4 py-3" nestedScrollEnabled>
              <Text selectable className="font-mono text-sm text-foreground">
                {interaction.output.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")}
              </Text>
            </ScrollView>,
            <ListInputRow
              key="input"
              accessibilityLabel={gt`Terminal response`}
              placeholder={gt`Terminal response`}
              secret
              value={values.input ?? ""}
              disabled={disabled}
              onChangeText={changeValue("input")}
            />,
            <SettingsActionRow
              key="send"
              icon="arrow.up"
              label={gt`Send response`}
              disabled={disabled}
              onPress={() =>
                void send({ type: "terminal", data: `${values.input ?? ""}\r` }).then(clearDraft)
              }
            />,
          ]
        : null}
      {interaction?.type === "credentials"
        ? [
            ...interaction.fields.map((entry) => (
              <ListInputRow
                key={entry.name}
                label={entry.label}
                keyboard="verbatim"
                secret={entry.secret}
                value={values[entry.name] ?? ""}
                disabled={disabled}
                onChangeText={changeValue(entry.name)}
              />
            )),
            <SettingsActionRow
              key="connect"
              icon="person.crop.circle"
              label={gt`Connect`}
              disabled={disabled}
              onPress={() => void send({ type: "credentials", values }).then(clearDraft)}
            />,
          ]
        : null}
      {interaction?.type === "plaintextStorage"
        ? [
            <Text key="question" className="px-4 py-3 text-foreground">
              {m(plaintextStorageQuestion(name, environment.label))}
            </Text>,
            <SettingsActionRow
              key="allow"
              icon="doc.text"
              label={gt`Save without encryption`}
              disabled={disabled}
              onPress={() => void send({ type: "plaintextStorage", allow: true })}
            />,
            <SettingsActionRow
              key="decline"
              icon="xmark"
              label={gt`Don't save`}
              disabled={disabled}
              onPress={() => void send({ type: "plaintextStorage", allow: false })}
            />,
          ]
        : null}
      {showCallback
        ? [
            <ListInputRow
              key="callback"
              accessibilityLabel={callbackIsCode ? gt`Paste the code` : gt`Final localhost URL`}
              placeholder={callbackIsCode ? gt`Paste the code` : gt`Final localhost URL`}
              keyboard="url"
              secret={callbackIsCode ? true : undefined}
              value={values.callback ?? ""}
              disabled={disabled}
              onChangeText={changeValue("callback")}
            />,
            <SettingsActionRow
              key="continue"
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
                ).then(clearDraft);
              }}
            />,
          ]
        : null}
      {active ? null : signInKey?.row}
    </SettingsSection>
  );
}

function ProviderAccountSummary({
  name,
  program,
  status,
  email,
}: {
  /** Null where the page is about this provider, and so says its name. */
  readonly name: string | null;
  /** What it runs, when its own name doesn't say. */
  readonly program: string | null;
  readonly status: string | null | undefined;
  readonly email: string | undefined;
}) {
  const gt = useGT();
  const [revealed, setRevealed] = useState(false);
  const says = email ? gt`Signed in as ${{ email: revealed ? email : "••••••@••••••" }}` : status;
  const under = name === null ? program : [program, says].filter(Boolean).join(" · ");
  const content = (
    <>
      <Text
        accessibilityLiveRegion={name === null ? "polite" : "none"}
        textRole="body"
        className="text-foreground"
        numberOfLines={name === null ? 2 : 1}
      >
        {name ?? says}
      </Text>
      {under ? (
        <Text
          accessibilityLiveRegion={name === null ? "none" : "polite"}
          textRole="footnote"
          className="text-foreground-muted"
          numberOfLines={email ? 1 : 2}
        >
          {under}
        </Text>
      ) : null}
    </>
  );
  if (!email) {
    return (
      <View
        accessible
        accessibilityLabel={[name, program, status].filter(Boolean).join(", ")}
        className="min-w-0 shrink grow gap-0.5"
      >
        {content}
      </View>
    );
  }
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={[name, program, status, revealed ? email : null]
        .filter(Boolean)
        .join(", ")}
      accessibilityHint={revealed ? gt`Hides the account email` : gt`Reveals the account email`}
      onPress={() => setRevealed((value) => !value)}
      className="min-w-0 shrink grow gap-0.5"
    >
      {content}
    </Pressable>
  );
}

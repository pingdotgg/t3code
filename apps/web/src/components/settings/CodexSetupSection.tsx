import { thrownErrorMessage } from "@t3tools/client-runtime/errors";

import { useAtomValue } from "@effect/atom-react";
import * as Option from "effect/Option";
import { AuthProvidersManageScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ChatGptHandoffInput,
  ChatGptTransferredProfile,
} from "@t3tools/contracts/providerSetup";
import type { ServerProvider } from "@t3tools/contracts/server";
import { useEnvironmentScope, usePreparedConnection } from "../../state/session";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  isProviderInstallActive,
  managedCodexStatus,
  managedCodexUpdateAvailable,
} from "@t3tools/client-runtime/provider-install";
import {
  CHATGPT_METHOD,
  chatGptSignInHint,
  chatGptSignOutWarning,
  OTHER_CHATGPT_ACCOUNT_METHOD,
  savedChatGptAccounts,
} from "@t3tools/client-runtime/chatgpt-accounts";
import { isProviderSignInActive, providerNames } from "@t3tools/client-runtime/provider-sign-in";
import { providerVersionState } from "@t3tools/client-runtime/provider-update";
import { codexAuthHandoffUrl } from "@t3tools/shared/codexAuthHandoff";
import { providerAuthReturnUrl } from "@t3tools/shared/providerAuthReturnUrl";
import { ChevronRightIcon, ExternalLinkIcon } from "lucide-react";
import { useEffect, useEffectEvent, useId, useRef, useState } from "react";
import { T, useGT, useMessages } from "gt-react";

import { useFinishedToast } from "../../hooks/useFinishedToast";
import { ensureLocalApi } from "../../localApi";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { waitForQuerySettled } from "../../state/waitForQuerySettled";
import { Button } from "../ui/button";
import { ChatGptConnectionButton } from "./ChatGptConnectionButton";
import { ChatGptUsageButton } from "./ChatGptUsageButton";
import { ChatGptAccountPicker } from "./ChatGptAccountPicker";
import { Input } from "../ui/input";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import {
  AccountEmail,
  CopySignInLinkButton,
  ProviderAccountMenu,
  SignInStatus,
  useSignInPlace,
} from "./ProviderAuthenticationSection";
import { DownloadProgress } from "./ProviderSetupSection";
import { SettingsRow } from "./settingsLayout";
import { AddCodexAccountDialog } from "./AddCodexAccountDialog";
import {
  isLocalConnection,
  prefersClientCallback,
  readChatGptSignInRouting,
} from "./providerSignInRouting";
import {
  settleAuthorizationPage,
  settleHandoffAuthorizationPage,
  settleProviderInstall,
} from "./CodexSetupSection.logic";
import { useFormattingLocale } from "~/i18n/I18nProvider";

const noop = () => undefined;

type CodexAction =
  | "signIn"
  | "import"
  | "callback"
  | "cancel"
  | "update"
  | "removeMethod"
  | "signOut";

interface CodexSetupSectionProps {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly provider: ServerProvider | undefined;
  readonly mode: "managed" | "existing";
  readonly enabled: boolean;
  readonly readOnly?: boolean;
  readonly onModeChange: (mode: "managed" | "existing") => void;
  readonly autoStart?: boolean;
  readonly onAutoStartConsumed?: () => void;
  readonly onSignInCancelled?: (() => void) | undefined;
  /** Onboarding telemetry for the managed "Continue with ChatGPT" button. */
}

export function CodexSetupSection(props: CodexSetupSectionProps) {
  const gt = useGT();
  const content =
    props.mode === "existing" ? null : !props.provider?.setup?.canAuthenticate ? (
      <SettingsRow
        title={gt`ChatGPT account`}
        description={<SignInStatus busy>{gt`Preparing sign-in…`}</SignInStatus>}
      />
    ) : (
      <ManagedCodexSetup
        key={`${props.environmentId}:${props.instanceId}`}
        {...props}
        autoStart={props.autoStart === true}
        onAutoStartConsumed={() => props.onAutoStartConsumed?.()}
      />
    );
  return content;
}

export function AddManagedCodexAccountDialog({
  environmentId,
  onClose,
  onAccountCreated,
}: {
  readonly environmentId: EnvironmentId;
  readonly onClose: () => void;
  readonly onAccountCreated?:
    | ((instanceId: ProviderInstanceId, displayName: string) => void)
    | undefined;
}) {
  const canManageProviders = useEnvironmentScope(environmentId, AuthProvidersManageScope);
  return (
    <AddCodexAccountDialog
      environmentId={environmentId}
      onClose={onClose}
      onAccountCreated={onAccountCreated}
      renderSetup={(instanceId, provider) => (
        <ManagedCodexSetup
          key={instanceId}
          environmentId={environmentId}
          instanceId={instanceId}
          provider={provider}
          mode="managed"
          enabled
          readOnly={!canManageProviders}
          autoStart
          onAutoStartConsumed={noop}
          onModeChange={noop}
          onSignInCancelled={onClose}
          allowExistingCli={false}
        />
      )}
    />
  );
}

function ManagedCodexSetup({
  environmentId,
  instanceId,
  provider,
  enabled,
  readOnly,
  onModeChange,
  autoStart,
  onAutoStartConsumed,
  allowExistingCli = true,
  onSignInCancelled,
}: CodexSetupSectionProps & {
  readonly autoStart: boolean;
  readonly onAutoStartConsumed: () => void;
  readonly allowExistingCli?: boolean;
}) {
  const resolveMessage = useMessages();
  const gt = useGT();
  const megabytes = new Intl.NumberFormat(useFormattingLocale(), {
    minimumFractionDigits: 1,
    maximumFractionDigits: 1,
  });
  const target = { environmentId, input: { instanceId } };
  const authQuery = useEnvironmentQuery(serverEnvironment.providerAuthState(target), useMessages());
  const installQuery = useEnvironmentQuery(
    serverEnvironment.providerInstallState(target),
    useMessages(),
  );
  const [handoff, setHandoff] = useState<{
    environmentId: EnvironmentId;
    input: ChatGptHandoffInput;
  } | null>(null);
  const handoffQuery = useEnvironmentQuery(
    handoff ? serverEnvironment.chatGptHandoffState(handoff) : null,
    useMessages(),
  );
  const auth = handoffQuery.data?.phase === "auth" ? handoffQuery.data.state : authQuery.data;
  const [accountPickerOpen, setAccountPickerOpen] = useState(false);
  const [requestedMethodId, setRequestedMethodId] = useState(CHATGPT_METHOD);
  const reconnectEmail = auth?.methods?.find(
    (method) => method.id === CHATGPT_METHOD,
  )?.accountEmail;
  const signInHint = chatGptSignInHint(auth, requestedMethodId);
  const hasSavedAccount = savedChatGptAccounts(auth?.methods).length > 0;
  const url = auth?.interaction?.type === "browser" ? auth.interaction.url : auth?.authorizationUrl;
  const installation = installQuery.data;
  // The server stops answering these queries for a CLI instance before the new
  // mode reaches this screen, which then unmounts it.
  const [leavingForCli, setLeavingForCli] = useState(false);
  const local = isLocalConnection(Option.getOrNull(usePreparedConnection(environmentId)));
  const options = { reportFailure: false, reportDefect: false };
  const startAuth = useAtomCommand(serverEnvironment.startProviderAuth, options);
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, options);
  const completeAuth = useAtomCommand(serverEnvironment.completeProviderAuth, options);
  const cancelAuth = useAtomCommand(serverEnvironment.cancelProviderAuth, options);
  const logoutAuth = useAtomCommand(serverEnvironment.logoutProviderAuth, options);
  const removeAuthMethod = useAtomCommand(serverEnvironment.removeProviderAuthMethod, options);
  const canRemoveAuthMethod = useAtomValue(
    serverEnvironment.removeProviderAuthMethod.permissionAtom(environmentId),
  );
  const startInstall = useAtomCommand(serverEnvironment.startProviderInstall, options);
  const cancelInstall = useAtomCommand(serverEnvironment.cancelProviderInstall, options);
  const reconnectProfile = useAtomCommand(serverEnvironment.chatGptReconnectProfile, options);
  const importProfile = useAtomCommand(serverEnvironment.chatGptImportProfile, options);
  const clientCallback = !handoff && prefersClientCallback(local);
  const remoteWeb = clientCallback && !window.desktopBridge;
  const returnUrl = new URL(window.location.href);
  if (returnUrl.pathname === "/welcome") returnUrl.hash = `agents:${environmentId}`;
  if (returnUrl.pathname === "/settings/providers")
    returnUrl.searchParams.set("instanceId", instanceId);
  const needsManualCallback = remoteWeb;
  const callbackHelpId = useId();
  const [callbackHelpOpen, setCallbackHelpOpen] = useState(false);
  const [callbackDraft, setCallbackDraft] = useState({ flowId: "", value: "" });
  const callbackUrl = callbackDraft.flowId === auth?.flowId ? callbackDraft.value : "";
  const [pending, setPending] = useState<CodexAction | null>(null);
  const [awaitingProvider, setAwaitingProvider] = useState<"sign-in" | "handoff" | null>(null);
  const pendingRef = useRef(false);
  const [error, setError] = useState<string | null>(null);
  // The setup or sign-in this client started. Its follow-up steps (sign in
  // once the install lands, open the page once the flow waits) belong to it
  // alone, so Cancel, a new attempt, or unmounting abort them.
  const operation = useRef<AbortController | null>(null);
  const beginOperation = () => {
    operation.current?.abort();
    const controller = new AbortController();
    operation.current = controller;
    return controller.signal;
  };
  const abortOperation = () => operation.current?.abort();
  // Once the card unmounts, nothing may start a sign-in or open a page on its behalf.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- aborts the in-flight setup or sign-in AbortController on unmount
  useEffect(() => () => operation.current?.abort(), []);
  const [autoStartHandled, setAutoStartHandled] = useState(false);
  const installed = installation?.installedVersion != null;
  const authenticated = provider?.auth.status === "authenticated";
  const updateAvailable = managedCodexUpdateAvailable(installation);
  // The page's header offers this update when it can run it.
  const offersUpdate =
    updateAvailable &&
    providerVersionState(provider, { enabled, dispatching: false }, resolveMessage).run === null;
  const finishingSignIn =
    awaitingProvider !== null &&
    !authenticated &&
    (auth?.phase === "succeeded" || awaitingProvider === "handoff");
  if (
    awaitingProvider !== null &&
    (authenticated || auth?.phase === "failed" || auth?.phase === "cancelled")
  ) {
    setAwaitingProvider(null);
  }
  // The server does not refresh the provider snapshot when a sign-in flow
  // succeeds, and the flow can finish elsewhere (callback, pasted redirect URL).
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- asks the server to refresh the provider snapshot once the sign-in flow succeeds
  useEffect(() => {
    if (awaitingProvider && auth?.phase === "succeeded") {
      void refreshProviders({ environmentId, input: { instanceId } });
    }
  }, [awaitingProvider, auth?.phase, refreshProviders, environmentId, instanceId]);
  const startingAutomatically = autoStart && !autoStartHandled;
  const waitingForAuthState =
    awaitingProvider === "sign-in" && !authenticated && (auth === null || auth.phase === "idle");
  const authInProgress =
    finishingSignIn ||
    waitingForAuthState ||
    handoff !== null ||
    auth?.phase === "starting" ||
    auth?.phase === "waiting" ||
    auth?.phase === "verifying";
  const installActive = isProviderInstallActive(installation);
  const authActive =
    startingAutomatically || authInProgress || (pending === "signIn" && !installActive);
  const queryFailed = !leavingForCli && (authQuery.error !== null || installQuery.error !== null);
  const unavailable = readOnly || !enabled || pending !== null || queryFailed;
  const busy = pending !== null || authInProgress || installActive;
  const { name } = provider === undefined ? { name: gt`Codex` } : providerNames(provider);
  const signedInTitle = gt`Signed in to ${{ provider: name }}`;
  // A handed-off sign-in finishes in `transferProfile` instead.
  useFinishedToast(
    {
      running: isProviderSignInActive(authQuery.data),
      succeeded: authQuery.data?.phase === "succeeded",
    },
    signedInTitle,
  );
  useFinishedToast(
    {
      running: installActive && authenticated,
      succeeded: installation?.phase === "succeeded",
    },
    gt`Updated Codex`,
  );

  const run = async <A, E>(
    action: CodexAction,
    request: () => Promise<AtomCommandResult<A, E>>,
    onSuccess?: (value: A) => void,
  ) => {
    if (pendingRef.current) return false;
    pendingRef.current = true;
    setPending(action);
    setError(null);
    let succeeded = false;
    try {
      const result = await request();
      if (result._tag === "Failure") {
        if (!isAtomCommandInterrupted(result)) {
          const failure = squashAtomCommandFailure(result);
          setError(
            failure instanceof Error
              ? (thrownErrorMessage(failure, resolveMessage) ?? failure.message)
              : gt`Codex setup failed. Try again.`,
          );
        }
      } else {
        succeeded = true;
        onSuccess?.(result.value);
      }
    } catch {
      setError(gt`Codex setup failed. Try again.`);
    }
    pendingRef.current = false;
    setPending(null);
    return succeeded;
  };

  const handoffId = useId();
  const handoffSequence = useRef(0);
  const importedAttempt = useRef<string | null>(null);
  const [transferFailed, setTransferFailed] = useState(false);
  const transferProfile = async (profile: ChatGptTransferredProfile) => {
    const succeeded = await run("import", () =>
      importProfile({ environmentId, input: { instanceId, profile } }),
    );
    if (succeeded) {
      setAwaitingProvider("handoff");
      setHandoff(null);
      toastManager.add({ type: "success", title: signedInTitle });
    }
    setTransferFailed(!succeeded);
  };
  const transferFinishedProfile = useEffectEvent((profile: ChatGptTransferredProfile) =>
    transferProfile(profile),
  );
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- imports the finished handoff profile to the server once per attempt when the handoff query completes
  useEffect(() => {
    if (!handoff || handoffQuery.data?.phase !== "finished") return;
    const attemptId = handoff.input.attemptId;
    if (importedAttempt.current === attemptId) return;
    importedAttempt.current = attemptId;
    void transferFinishedProfile(handoffQuery.data.profile);
  }, [handoff, handoffQuery.data]);
  if (
    handoff &&
    (handoffQuery.error ||
      (handoffQuery.data?.phase === "auth" &&
        ["failed", "cancelled"].includes(handoffQuery.data.state.phase)))
  ) {
    setError(
      handoffQuery.data?.phase === "auth"
        ? (handoffQuery.data.state.message ?? gt`ChatGPT sign-in could not finish. Try again.`)
        : gt`ChatGPT sign-in on the primary environment was interrupted. Try again.`,
    );
    setHandoff(null);
  }
  const cancelSignIn = () => {
    setAwaitingProvider(null);
    if (handoff) {
      setHandoff(null);
      return Promise.resolve();
    }
    return run("cancel", () =>
      cancelAuth({ environmentId, input: { instanceId, flowId: auth!.flowId! } }),
    );
  };

  const receivingCallback = useRef<string | null>(null);
  const openPage = async (
    authorizationUrl: string,
    flowId: string | null,
    viaClientCallback: boolean,
  ) => {
    let waitingForCallback = false;
    try {
      const receive = window.desktopBridge?.receiveProviderAuthCallback;
      if (receive && viaClientCallback && flowId) {
        if (receivingCallback.current === authorizationUrl) {
          await ensureLocalApi().shell.openExternal(authorizationUrl);
          return;
        }
        receivingCallback.current = authorizationUrl;
        waitingForCallback = true;
        const callbackUrl = await receive(authorizationUrl);
        if (receivingCallback.current !== authorizationUrl) return;
        receivingCallback.current = null;
        await run("callback", () =>
          completeAuth({ environmentId, input: { instanceId, flowId, callbackUrl } }),
        );
      } else {
        await ensureLocalApi().shell.openExternal(authorizationUrl);
      }
    } catch {
      // Cancelling sign-in ends the callback wait with a rejection; that is no failure.
      if (waitingForCallback && receivingCallback.current !== authorizationUrl) return;
      receivingCallback.current = null;
      // The paste field sits behind "Having trouble signing in?", so open it with the error.
      setCallbackHelpOpen(true);
      setError(gt`Could not finish sign-in on this computer. Try again.`);
    }
  };

  const signIn = async (methodId: string, signal: AbortSignal) => {
    if (pendingRef.current) return;
    setTransferFailed(false);
    setRequestedMethodId(methodId);
    const returnUrl = new URL(window.location.href);
    if (returnUrl.pathname === "/welcome") returnUrl.hash = `agents:${environmentId}`;
    if (returnUrl.pathname === "/settings/providers")
      returnUrl.searchParams.set("instanceId", instanceId);
    const { clientCallback, remoteWeb, primaryAuthEnvironmentId } =
      readChatGptSignInRouting(environmentId);
    if (primaryAuthEnvironmentId) {
      const attemptId = `${handoffId}:${++handoffSequence.current}`;
      await run(
        "signIn",
        () => reconnectProfile({ environmentId, input: { instanceId, methodId } }),
        (profile) => {
          const nextHandoff = {
            environmentId: primaryAuthEnvironmentId,
            input: {
              instanceId,
              environmentId,
              attemptId,
              returnUrl: returnUrl.toString(),
              profile,
            },
          };
          setHandoff(nextHandoff);
          void waitForQuerySettled({
            registry: appAtomRegistry,
            atom: serverEnvironment.chatGptHandoffState(nextHandoff),
            settle: settleHandoffAuthorizationPage,
            signal,
          }).then((page) => {
            if (page && !signal.aborted) void openPage(page, null, false);
          });
        },
      );
      return;
    }
    await run(
      "signIn",
      () =>
        startAuth({
          environmentId,
          input: {
            instanceId,
            methodId,
            returnUrl: returnUrl.toString(),
            callbackMode: clientCallback ? "client" : "server",
          },
        }),
      (started) => {
        setAwaitingProvider("sign-in");
        const startedFlowId = started.flowId;
        // A remote browser cannot receive the callback, so the user opens the page from the card.
        if (remoteWeb || startedFlowId === null) return;
        const startedPage = settleAuthorizationPage(started, startedFlowId);
        void (
          startedPage !== undefined
            ? Promise.resolve(startedPage)
            : waitForQuerySettled({
                registry: appAtomRegistry,
                atom: serverEnvironment.providerAuthState(target),
                settle: (state) => settleAuthorizationPage(state, startedFlowId),
                signal,
              })
        ).then((page) => {
          if (page && !signal.aborted) void openPage(page, startedFlowId, clientCallback);
        });
      },
    );
  };

  const setup = async (methodId = CHATGPT_METHOD) => {
    if (unavailable || busy) return;
    const signal = beginOperation();
    if (installed && !updateAvailable) {
      await signIn(methodId, signal);
      return;
    }
    await run(
      "signIn",
      () => startInstall({ environmentId, input: { instanceId } }),
      (started) => {
        void waitForQuerySettled({
          registry: appAtomRegistry,
          atom: serverEnvironment.providerInstallState(target),
          settle: (current) => settleProviderInstall(started, current),
          signal,
        }).then((ready) => {
          if (ready && !signal.aborted) void signIn(methodId, signal);
        });
      },
    );
  };

  if (
    autoStart &&
    !autoStartHandled &&
    !unavailable &&
    !busy &&
    installation !== null &&
    provider?.setup?.canInstall
  ) {
    setAutoStartHandled(true);
  }
  const startAutomatically = useEffectEvent(() => {
    onAutoStartConsumed();
    void setup();
  });
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- dispatches the automatic setup server command after the auto-start flag commits
  useEffect(() => {
    // oxlint-disable-next-line react/set-state-in-effect -- Starting setup dispatches a server command, which marks itself pending before it awaits.
    if (autoStartHandled) startAutomatically();
  }, [autoStartHandled]);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels the desktop bridge provider auth callback when the URL changes or the card unmounts
  useEffect(() => {
    if (!clientCallback || !url || !window.desktopBridge) return;
    return () => {
      if (receivingCallback.current === url) receivingCallback.current = null;
      void window.desktopBridge?.cancelProviderAuthCallback(url).catch(() => undefined);
    };
  }, [clientCallback, url]);

  const chooseAccount = () => {
    if (hasSavedAccount) setAccountPickerOpen(true);
    else void setup(authenticated ? OTHER_CHATGPT_ACCOUNT_METHOD : CHATGPT_METHOD);
  };

  const signOut = async () => {
    const confirmed = await ensureLocalApi().dialogs.confirm(
      gt`Sign out of ${{ provider: name }}? This stops running threads that share this sign-in. Thread history is kept.`,
    );
    if (confirmed && (await run("signOut", () => logoutAuth(target)))) {
      toastManager.add({ type: "success", title: gt`Signed out of ${{ provider: name }}` });
    }
  };

  const removeMethod = async (methodId: string) => {
    const connection = auth?.methods?.find((method) => method.id === methodId)?.name;
    if (connection === undefined) return;
    const confirmed = await ensureLocalApi().dialogs.confirm(
      gt`Remove the connection to ${{ connection }}? You can sign in with that account again.`,
      { variant: "destructive" },
    );
    if (confirmed) {
      await run("removeMethod", () =>
        removeAuthMethod({ environmentId, input: { instanceId, methodId } }),
      );
    }
  };

  const signInPageUrl = authActive && !finishingSignIn && auth?.phase === "waiting" ? url : null;
  const handedOffProfile =
    handoffQuery.data?.phase === "finished" ? handoffQuery.data.profile : null;
  const email = provider?.auth.email?.trim();
  const signInPlace = useSignInPlace(environmentId);
  const accountDescription = authActive ? (
    <SignInStatus busy={!transferFailed}>
      {finishingSignIn || handedOffProfile !== null
        ? gt`Finishing sign-in…`
        : signInHint !== null
          ? resolveMessage(signInHint)
          : signInPageUrl
            ? gt`Waiting for you to finish in your browser…`
            : (auth?.message ?? gt`Starting sign-in…`)}
    </SignInStatus>
  ) : installActive ? (
    <SignInStatus busy>
      <span className="tabular-nums">
        {managedCodexStatus(installation, megabytes, resolveMessage)}
      </span>
    </SignInStatus>
  ) : authenticated ? (
    email ? (
      <span className="flex min-w-0 items-baseline gap-1 whitespace-nowrap">
        <T>
          Signed in as <AccountEmail email={email} />
        </T>
      </span>
    ) : (
      gt`Signed in with ChatGPT.`
    )
  ) : !enabled ? (
    gt`Turn on ${{ provider: name }} to sign in.`
  ) : reconnectEmail ? (
    <span className="flex min-w-0 items-baseline gap-1 whitespace-nowrap">
      <T>
        Previously signed in as <AccountEmail email={reconnectEmail} />
      </T>
    </span>
  ) : signInPlace !== null ? (
    gt`Sign in to use it on ${{ environment: signInPlace }}.`
  ) : (
    gt`Use your ChatGPT subscription.`
  );

  const handoffUrl =
    needsManualCallback && url && auth?.flowId && providerAuthReturnUrl(returnUrl.toString())
      ? codexAuthHandoffUrl(
          {
            authorizationUrl: url,
            returnUrl: returnUrl.toString(),
            environmentId,
            instanceId,
            flowId: auth.flowId,
          },
          import.meta.env.DEV,
        )
      : null;
  const callbackCompletion =
    !handoff && auth?.phase === "waiting" && url ? (
      <div className="flex w-full flex-col items-start gap-3 text-xs leading-relaxed text-muted-foreground">
        <p>
          <T>If sign-in doesn't return to Cue, paste the URL from the final localhost page.</T>
        </p>
        <form
          className="flex w-full flex-col gap-2 sm:flex-row sm:items-center"
          onSubmit={(event) => {
            event.preventDefault();
            if (!auth.flowId || !callbackUrl.trim()) return;
            const value = callbackUrl.trim();
            const submittedFlowId = auth.flowId;
            void run("callback", () =>
              completeAuth({
                environmentId,
                input: { instanceId, flowId: submittedFlowId, callbackUrl: value },
              }),
            ).then((connected) => {
              if (connected) setCallbackDraft({ flowId: submittedFlowId, value: "" });
            });
          }}
        >
          <div className="min-w-0 flex-1">
            <Input
              size="sm"
              aria-label={gt`ChatGPT sign-in redirect URL`}
              type="password"
              autoComplete="off"
              placeholder={gt`Paste the URL from the sign-in tab`}
              value={callbackUrl}
              maxLength={16_384}
              disabled={pending !== null || readOnly}
              onChange={(event) =>
                setCallbackDraft({ flowId: auth.flowId ?? "", value: event.target.value })
              }
            />
          </div>
          <Button
            size="sm"
            variant="outline"
            type="submit"
            disabled={pending !== null || readOnly || !callbackUrl.trim()}
          >
            {pending === "callback" ? <Spinner aria-hidden /> : null}
            <T>Connect</T>
          </Button>
        </form>
        {handoffUrl ? (
          <Button size="sm" variant="outline" render={<a href={handoffUrl} />}>
            <T>Use Cue desktop for automatic return</T>
          </Button>
        ) : null}
      </div>
    ) : null;
  const callbackFallback = needsManualCallback ? (
    callbackCompletion
  ) : callbackCompletion ? (
    <div className="flex flex-col items-start gap-2">
      <Button
        size="xs"
        variant="ghost-muted"
        aria-expanded={callbackHelpOpen}
        aria-controls={callbackHelpId}
        onClick={() => setCallbackHelpOpen((open) => !open)}
      >
        <T>Having trouble signing in?</T>
        <ChevronRightIcon className={callbackHelpOpen ? "rotate-90" : undefined} />
      </Button>
      {callbackHelpOpen ? (
        <div id={callbackHelpId} className="w-full">
          {callbackCompletion}
        </div>
      ) : null}
    </div>
  ) : null;

  const accountPicker = (
    <ChatGptAccountPicker
      open={accountPickerOpen}
      methods={auth?.methods ?? []}
      onClose={() => setAccountPickerOpen(false)}
      disabled={unavailable || busy}
      canRemove={canRemoveAuthMethod}
      error={error}
      signedIn={authenticated}
      removing={pending === "removeMethod"}
      onRemove={(methodId) => void removeMethod(methodId)}
      onSelect={(methodId) => {
        setAccountPickerOpen(false);
        void setup(
          auth?.methods?.some((method) => method.id === methodId)
            ? methodId
            : OTHER_CHATGPT_ACCOUNT_METHOD,
        );
      }}
    />
  );

  const logoutWarning = chatGptSignOutWarning(auth);

  const problem =
    error ??
    (installation?.phase === "failed"
      ? installation.message
      : queryFailed
        ? gt`Could not read Codex setup status. Reconnect and try again.`
        : !authActive && auth?.phase === "failed"
          ? auth.message
          : null);
  const installNote =
    !authActive && !authenticated && enabled && !installed && installation?.phase === "idle"
      ? managedCodexStatus(installation, megabytes, resolveMessage)
      : null;
  const downloadPercent =
    installation?.phase === "downloading" && installation.totalBytes
      ? Math.min(100, (installation.downloadedBytes / installation.totalBytes) * 100)
      : null;
  const refreshing = authQuery.isPending || installQuery.isPending;

  return (
    <>
      <SettingsRow
        title={gt`ChatGPT account`}
        description={accountDescription}
        status={
          downloadPercent !== null || installNote || logoutWarning || problem ? (
            <div className="space-y-1">
              {downloadPercent !== null ? (
                <DownloadProgress
                  label={gt`${{ name: "Codex" }} download`}
                  percent={downloadPercent}
                />
              ) : null}
              {installNote ? <p>{installNote}</p> : null}
              {logoutWarning ? <p role="alert">{logoutWarning}</p> : null}
              {problem ? (
                <p role="alert" className="text-destructive [overflow-wrap:anywhere]">
                  {problem}
                </p>
              ) : null}
            </div>
          ) : undefined
        }
        control={
          <div className="flex flex-wrap items-center gap-2 @min-[32rem]/settings-row:justify-end">
            {queryFailed ? (
              <Button
                size="sm"
                variant="outline"
                disabled={refreshing}
                onClick={() => {
                  authQuery.refresh();
                  installQuery.refresh();
                }}
              >
                {refreshing ? <Spinner aria-hidden /> : null}
                <T>Retry</T>
              </Button>
            ) : null}
            {authActive ? (
              <>
                {signInPageUrl ? (
                  <>
                    <Button
                      size="sm"
                      onClick={() =>
                        void openPage(signInPageUrl, auth?.flowId ?? null, clientCallback)
                      }
                    >
                      <T>Open sign-in page</T>
                      <ExternalLinkIcon />
                    </Button>
                    <CopySignInLinkButton
                      url={signInPageUrl}
                      onError={() => setError(gt`Could not copy the sign-in link.`)}
                    />
                  </>
                ) : handedOffProfile !== null && transferFailed ? (
                  <Button
                    size="sm"
                    disabled={pending !== null}
                    onClick={() => void transferProfile(handedOffProfile)}
                  >
                    {pending === "import" ? <Spinner aria-hidden /> : null}
                    <T>Retry connection</T>
                  </Button>
                ) : null}
                {!finishingSignIn && (handoff || auth?.flowId) ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-label={gt`Cancel sign-in`}
                    disabled={pending !== null || readOnly}
                    onClick={() => {
                      abortOperation();
                      void cancelSignIn();
                      onSignInCancelled?.();
                    }}
                  >
                    {pending === "cancel" ? <Spinner aria-hidden /> : null}
                    <T>Cancel</T>
                  </Button>
                ) : null}
              </>
            ) : installActive ? (
              installation?.operationId ? (
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label={gt`Cancel installation`}
                  disabled={pending !== null || readOnly}
                  onClick={() => {
                    abortOperation();
                    void run("cancel", () =>
                      cancelInstall({
                        environmentId,
                        input: { instanceId, operationId: installation.operationId! },
                      }),
                    );
                  }}
                >
                  {pending === "cancel" ? <Spinner aria-hidden /> : null}
                  <T>Cancel</T>
                </Button>
              ) : null
            ) : queryFailed ? null : authenticated ? (
              <>
                {offersUpdate ? (
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={unavailable || busy}
                    onClick={() =>
                      void run("update", () =>
                        startInstall({ environmentId, input: { instanceId } }),
                      )
                    }
                  >
                    {pending === "update" ? <Spinner aria-hidden /> : null}
                    <T>Update Codex</T>
                  </Button>
                ) : null}
                <ProviderAccountMenu
                  switchLabel={enabled ? gt`Switch account` : null}
                  pending={pending === "signOut"}
                  disabled={unavailable || busy}
                  signOutDisabled={readOnly === true || busy}
                  onSwitch={chooseAccount}
                  onSignOut={() => void signOut()}
                />
              </>
            ) : (
              <>
                <ChatGptConnectionButton
                  size="sm"
                  disabled={
                    unavailable ||
                    busy ||
                    (!installed ? !provider?.setup?.canInstall : !provider?.setup?.canAuthenticate)
                  }
                  onClick={chooseAccount}
                >
                  {hasSavedAccount ? gt`Reconnect account` : gt`Continue with ChatGPT`}
                </ChatGptConnectionButton>
                {allowExistingCli ? (
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={readOnly || busy}
                    onClick={() => {
                      setLeavingForCli(true);
                      onModeChange("existing");
                    }}
                  >
                    <T>Use existing CLI</T>
                  </Button>
                ) : null}
              </>
            )}
          </div>
        }
      >
        {callbackFallback ? <div className="py-2">{callbackFallback}</div> : null}
      </SettingsRow>
      {accountPicker}
      {authenticated ? (
        <SettingsRow
          title={gt`ChatGPT usage`}
          description={gt`Your limits and credits, on ChatGPT's site.`}
          control={<ChatGptUsageButton variant="outline" />}
        />
      ) : null}
    </>
  );
}

export function CodexManagedRuntimeFields({
  environmentId,
  instanceId,
  provider,
}: {
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly provider: ServerProvider | undefined;
}) {
  const gt = useGT();
  const installation = useEnvironmentQuery(
    serverEnvironment.providerInstallState({
      environmentId,
      input: { instanceId },
    }),
    useMessages(),
  );
  const paths = provider?.runtimePaths;
  return (
    <>
      <ManagedPathRow
        title={gt`Command`}
        description={gt`The copy of Codex that Cue installed.`}
        path={installation.data?.executablePath}
        missing={installation.error ? gt`Could not read runtime path` : gt`Not installed`}
      />
      <ManagedPathRow
        title={gt`Config folder`}
        description={gt`Where Codex keeps its settings and sessions.`}
        path={paths?.homePath}
        missing={gt({ context: "path cannot be read" })`Unavailable`}
      />
      {paths?.shadowHomePath ? (
        <ManagedPathRow
          title={gt`Account folder`}
          description={gt`Holds this account's sign-in. Everything else is shared with the config folder.`}
          path={paths.shadowHomePath}
          missing={null}
        />
      ) : null}
    </>
  );
}

/** A path T3 Code picks, shown to be read and copied, not edited. */
function ManagedPathRow({
  title,
  description,
  path,
  missing,
}: {
  readonly title: string;
  readonly description: string;
  readonly path: string | null | undefined;
  readonly missing: string | null;
}) {
  return (
    <SettingsRow
      title={title}
      description={description}
      control={
        path ? (
          <code className="max-w-full text-xs break-all text-muted-foreground select-all sm:max-w-80">
            {path}
          </code>
        ) : (
          <span className="text-xs text-muted-foreground">{missing}</span>
        )
      }
    />
  );
}

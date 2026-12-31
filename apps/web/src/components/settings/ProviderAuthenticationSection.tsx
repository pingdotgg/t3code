import { thrownErrorMessage } from "@t3tools/client-runtime/errors";

import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { signInChoices } from "@t3tools/client-runtime/chatgpt-accounts";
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
import { isProviderSnapshotHealthy } from "@t3tools/client-runtime/state/provider-instance-display";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ProviderAuthInteraction,
  ProviderAuthMethod,
  ProviderAuthRespondInput,
  ProviderAuthResponse,
} from "@t3tools/contracts/providerSetup";
import type { ServerProvider } from "@t3tools/contracts/server";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { lazy, Suspense, useRef, useState, type ReactNode, type Ref } from "react";
import { CheckIcon, ChevronDownIcon, CopyIcon, ExternalLinkIcon } from "lucide-react";

import { type ClipboardTarget, useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { useFinishedToast } from "../../hooks/useFinishedToast";
import { isWebUrl } from "@t3tools/shared/url";
import { ensureLocalApi } from "../../localApi";
import { useEnvironments } from "../../state/environments";
import { useEnvironmentQuery } from "../../state/query";
import { textDirection } from "../../textDirection";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { Alert, AlertDescription } from "../ui/alert";
import { Button } from "../ui/button";
import { Dialog } from "../ui/dialog";
import { Input } from "../ui/input";
import {
  Menu,
  MenuGroup,
  MenuGroupLabel,
  MenuItem,
  MenuPopup,
  MenuSeparator,
  MenuTrigger,
} from "../ui/menu";
import { Spinner } from "../ui/spinner";
import { toastManager } from "../ui/toast";
import { WizardFooter, WizardHeader, WizardPanel, WizardPopup } from "../ui/wizard";
import { SettingsRow } from "./settingsLayout";
import { RedactedSensitiveText } from "./RedactedSensitiveText";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { readProviderAuthCallbackMode } from "./providerSignInRouting";

const ProviderAuthTerminal = lazy(() => import("./ProviderAuthTerminal"));

interface SignInDialogSession {
  readonly previousFlowId: string | null;
  /** Null for a sign-in that already ran, whose method is not known here. */
  readonly methodId: string | null | undefined;
}

type SignInError = ProviderSignInError | { readonly message: string; readonly linkId: string };

type AccountAction = "start" | "open" | "respond" | "callback" | "cancel" | "signOut";

/** A key the provider can use in place of a sign-in. */
export interface SignInKeyChoice {
  /** Such as "Use API key". */
  readonly action: string;
  /** Such as "Sign in, or use an API key." */
  readonly choice: string;
  readonly onUse: () => void;
}

/** Named before a sign-in so it isn't done on the wrong environment. Null with only one. */
export function useSignInPlace(environmentId: EnvironmentId): string | null {
  const { environments } = useEnvironments();
  if (environments.length < 2) return null;
  return environments.find((entry) => entry.environmentId === environmentId)?.label ?? null;
}

/** The account row of a provider's page. Null where `providerAccountHasContent` says so. */
export function ProviderAuthenticationSection({
  environmentId,
  environmentLabel,
  instanceId,
  provider,
  readOnly,
  justInstalled = false,
  signInKey,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly instanceId: ProviderInstanceId;
  readonly provider: ServerProvider;
  readonly readOnly: boolean;
  /** The program was installed, which the provider's own next check has yet to report. */
  readonly justInstalled?: boolean;
  readonly signInKey?: SignInKeyChoice | undefined;
}) {
  const m = useMessages();
  const gt = useGT();
  const target = { environmentId, input: { instanceId } };
  const query = useEnvironmentQuery(serverEnvironment.providerAuthState(target), useMessages());
  const commands = { reportFailure: false, reportDefect: false };
  const start = useAtomCommand(serverEnvironment.startProviderAuth, commands);
  const respond = useAtomCommand(serverEnvironment.respondProviderAuth, commands);
  const complete = useAtomCommand(serverEnvironment.completeProviderAuth, commands);
  const cancel = useAtomCommand(serverEnvironment.cancelProviderAuth, commands);
  const logout = useAtomCommand(serverEnvironment.logoutProviderAuth, commands);
  const [draft, setDraft] = useState({ id: "", values: {} as Record<string, string> });
  const [error, setError] = useState<SignInError | null>(null);
  const [session, setSession] = useState<SignInDialogSession | null>(null);
  const [pending, setPending] = useState<AccountAction | null>(null);
  const pendingRef = useRef(false);
  const startedSession = useRef<SignInDialogSession | null>(null);
  const accountButtonRef = useRef<HTMLButtonElement>(null);
  const terminalQueue = useRef<ProviderAuthRespondInput[]>([]);
  const terminalSending = useRef(false);
  const auth = query.data;
  const interaction = auth?.interaction;
  const active = isProviderSignInActive(auth);
  const signedIn = isProviderSignedIn(provider, auth);
  const isDiscovering = !query.error && isDiscoveringSignInMethods(provider, auth);
  const needsExternalSetup = signsInOutsideApp(provider, auth);
  const usesCredentials = providerUsesCredentials(provider);
  const { name } = providerNames(provider);
  const signInPlace = useSignInPlace(environmentId);
  useFinishedToast(
    // An open dialog says so itself.
    { running: active, succeeded: auth?.phase === "succeeded" && session === null },
    gt`Signed in to ${{ provider: name }}`,
  );
  // The server only replays the last 16,384 characters of terminal output.
  const keepTerminal = active && interaction?.type === "terminal";
  const canAuthenticate = canProviderAuthenticate(provider, auth);
  const canStart = provider.enabled && provider.installed;
  const methods = signInChoices(auth?.methods ?? []);
  const keyMethod = methods.length === 2 ? methods.find(({ id }) => id === "apiKey") : undefined;
  const keyText =
    keyMethod === undefined
      ? signInKey
      : { action: gt`Use API key`, choice: gt`Sign in, or use an API key.` };
  const signInMethods = methods.filter((method) => method !== keyMethod);
  const waitsForBrowser =
    active &&
    auth?.phase === "waiting" &&
    (auth.authorizationUrl !== null ||
      interaction?.type === "browser" ||
      interaction?.type === "deviceCode");
  // The environment works or the browser does; other steps wait for the user.
  const showsProgress = active && (auth?.phase !== "waiting" || waitsForBrowser);
  const accountDescription = active
    ? auth?.phase === "starting"
      ? (auth.message ?? (usesCredentials ? gt`Connecting…` : gt`Starting sign-in…`))
      : waitsForBrowser
        ? gt`Waiting for you to finish in your browser…`
        : ((interaction ? null : auth?.message) ??
          (auth?.phase === "verifying"
            ? usesCredentials
              ? gt`Checking credentials and loading models…`
              : gt`Checking your account…`
            : interaction?.type === "terminal"
              ? gt`Complete sign-in in the terminal.`
              : interaction?.type === "credentials"
                ? gt`Enter your credentials to continue.`
                : gt`Choose how to save your sign-in.`))
    : canStart &&
        keyText &&
        provider.auth.status === "unauthenticated" &&
        (signInPlace === null || needsExternalSetup)
      ? keyText.choice
      : providerAccountStatus(
          provider,
          auth,
          {
            discovering: isDiscovering,
            checking: justInstalled && !provider.installed,
            environment: signInPlace,
          },
          m,
        );
  const ending = pending === "cancel" || pending === "signOut";
  const disabled = readOnly || pending !== null || query.error !== null || isDiscovering;
  const draftId = `${auth?.flowId ?? ""}:${interaction?.id ?? ""}`;
  const values = draft.id === draftId ? draft.values : {};
  const url =
    interaction?.type === "browser" || interaction?.type === "deviceCode"
      ? interaction.url
      : auth?.authorizationUrl;
  // The previous success can linger, and a fast change can skip every active render.
  const showSignedIn =
    signedIn &&
    session !== null &&
    auth?.phase === "succeeded" &&
    auth.flowId !== null &&
    auth.flowId !== session.previousFlowId;

  const errorApplies =
    error !== null &&
    ("linkId" in error
      ? auth?.phase === "waiting" && error.linkId === draftId
      : providerSignInErrorApplies(error, auth, signedIn));
  const problem =
    (errorApplies ? error.message : null) ??
    query.error ??
    (auth?.phase === "failed" && !pending ? auth.message : null);

  const sessionMethod =
    methods.length > 1 ? methods.find(({ id }) => id === session?.methodId)?.name : undefined;

  function setLinkError(message: string) {
    setError({ linkId: draftId, message });
  }

  function clearLinkError() {
    setError((current) => (current !== null && "linkId" in current ? null : current));
  }

  function closeDialog() {
    setError(null);
    setSession(null);
  }

  async function run(
    action: AccountAction,
    command: () => Promise<AtomCommandResult<unknown, unknown>>,
  ) {
    if (pendingRef.current) return false;
    pendingRef.current = true;
    setPending(action);
    setError(null);
    let succeeded = false;
    try {
      const result = await command();
      if (result._tag === "Success") succeeded = true;
      else if (!isAtomCommandInterrupted(result)) {
        const failure = squashAtomCommandFailure(result);
        setError({
          signedIn,
          from: auth,
          message:
            failure instanceof Error
              ? (thrownErrorMessage(failure, m) ?? failure.message)
              : gt`Provider sign-in failed. Try again.`,
        });
      }
    } catch {
      setError({ signedIn, from: auth, message: gt`Provider sign-in failed. Try again.` });
    }
    pendingRef.current = false;
    setPending(null);
    return succeeded;
  }

  const signOutBlocked = providerSignOutBlocked(provider);
  const storageQuestion = m(plaintextStorageQuestion(name, environmentLabel));

  async function send(response: ProviderAuthResponse, action: AccountAction = "respond") {
    if (!auth?.flowId || !interaction) return false;
    return run(action, () =>
      respond({
        environmentId,
        input: { instanceId, flowId: auth.flowId!, interactionId: interaction.id, response },
      }),
    );
  }

  async function openBrowser() {
    if (!url || readOnly) return;
    if (!isWebUrl(url)) {
      setLinkError(gt`This sign-in link is not a web address, so it was not opened.`);
      return;
    }
    const requiresConsent = interaction?.type === "browser" && interaction.requiresConsent;
    // Reserve tabs before awaiting consent; browsers block later opens.
    const pending = requiresConsent && !window.desktopBridge ? window.open("", "_blank") : null;
    if (pending) pending.opener = null;
    try {
      if (requiresConsent && !(await send({ type: "browser", action: "accept" }, "open"))) {
        pending?.close();
        return;
      }
      if (pending) pending.location.href = url;
      else await ensureLocalApi().shell.openExternal(url);
      setError(null);
    } catch {
      pending?.close();
      setLinkError(gt`Could not open the sign-in page. Copy the link and open it in your browser.`);
    }
  }

  function updateDraft(name: string, value: string) {
    setDraft({ id: draftId, values: { ...values, [name]: value } });
  }

  function startSignIn(methodId?: string) {
    // A sign-in still being started keeps running, so the dialog shows that one again.
    if (!pendingRef.current) {
      startedSession.current = { previousFlowId: auth?.flowId ?? null, methodId };
    }
    setSession(startedSession.current);
    void run("start", () =>
      start({
        environmentId,
        input: {
          instanceId,
          callbackMode: readProviderAuthCallbackMode(environmentId),
          ...(methodId === undefined ? {} : { methodId }),
        },
      }),
    );
  }

  function cancelSignIn() {
    const flowId = auth?.flowId;
    if (!flowId) return;
    void run("cancel", () => cancel({ environmentId, input: { instanceId, flowId } })).then(
      (cancelled) => {
        if (cancelled) setSession(null);
      },
    );
  }

  async function signOut() {
    const question = gt`Sign out of ${{ provider: name }} on ${{ environment: environmentLabel }}? This stops running threads that share this sign-in. Thread history is kept.`;
    const note = providerSignOutNote(provider, environmentLabel);
    const confirmed = await ensureLocalApi().dialogs.confirm(
      note === null ? question : `${question} ${m(note)}`,
    );
    if (confirmed && (await run("signOut", () => logout(target)))) {
      toastManager.add({ type: "success", title: gt`Signed out of ${{ provider: name }}` });
    }
  }

  // What went wrong with an action taken here stays, even once the row has nothing else to say.
  if (!providerAccountHasContent(provider, auth) && !errorApplies && session === null) return null;

  const documentationUrl = needsExternalSetup ? provider.setup?.documentationUrl : undefined;
  const email = signedIn && !active ? provider.auth.email?.trim() : undefined;

  const address = email ? (
    <span className="flex min-w-0 items-baseline gap-1 whitespace-nowrap">
      <T>
        Signed in as <AccountEmail email={email} />
      </T>
    </span>
  ) : null;
  const status = <SignInStatus busy={showsProgress}>{accountDescription}</SignInStatus>;
  const startLabel =
    auth?.phase === "failed"
      ? usesCredentials
        ? gt`Retry connection`
        : gt`Retry sign-in`
      : usesCredentials
        ? gt`Connect`
        : gt`Sign in`;
  // Stays focusable while its own sign-in starts, so a closing dialog can return focus to it.
  const startDisabled = (disabled && pending !== "start") || !auth;

  return (
    <>
      <SettingsRow
        title={gt`Account`}
        description={address ?? status}
        status={
          problem && session === null ? (
            <p role="alert" className="text-destructive [overflow-wrap:anywhere]">
              {problem}
            </p>
          ) : undefined
        }
        control={
          query.error ? (
            <Button size="sm" variant="outline" disabled={query.isPending} onClick={query.refresh}>
              {query.isPending ? <Spinner aria-hidden /> : null}
              <T>Retry</T>
            </Button>
          ) : active ? (
            auth?.flowId ? (
              <>
                <Button
                  ref={accountButtonRef}
                  size="sm"
                  variant="outline"
                  disabled={readOnly}
                  aria-disabled={ending || undefined}
                  onClick={() => {
                    if (!ending) setSession({ previousFlowId: null, methodId: null });
                  }}
                >
                  <T>Continue sign-in</T>
                </Button>
                <Button
                  size="sm"
                  variant="ghost"
                  aria-label={gt`Cancel sign-in`}
                  disabled={disabled}
                  onClick={cancelSignIn}
                >
                  {pending === "cancel" ? <Spinner aria-hidden /> : null}
                  <T>Cancel</T>
                </Button>
              </>
            ) : undefined
          ) : needsExternalSetup ? (
            documentationUrl ? (
              <Button
                size="sm"
                variant="outline"
                render={<a href={documentationUrl} target="_blank" rel="noreferrer" />}
              >
                <T>Open docs</T>
                <ExternalLinkIcon />
              </Button>
            ) : undefined
          ) : (
            <>
              {signedIn ? (
                <ProviderAccountMenu
                  switchLabel={
                    canAuthenticate && canStart
                      ? usesCredentials
                        ? gt`Reconnect`
                        : gt`Switch account`
                      : null
                  }
                  methods={methods}
                  signInKey={signInKey}
                  pending={pending === "start" || pending === "signOut"}
                  buttonRef={accountButtonRef}
                  disabled={startDisabled}
                  signOutDisabled={disabled || !auth}
                  onSwitch={startSignIn}
                  onSignOut={
                    (provider.auth.canLogout ?? provider.setup?.canAuthenticate)
                      ? () => void signOut()
                      : null
                  }
                  signOutBlocked={signOutBlocked && m(signOutBlocked)}
                />
              ) : canAuthenticate ? (
                <>
                  {keyText ? (
                    <Button
                      size="sm"
                      variant="outline"
                      // Signing in with a key needs the program, while saving one for it doesn't.
                      disabled={readOnly || (keyMethod !== undefined && (disabled || !canStart))}
                      onClick={() => (keyMethod ? startSignIn(keyMethod.id) : signInKey?.onUse())}
                    >
                      {keyText.action}
                    </Button>
                  ) : null}
                  <StartSignInButton
                    label={startLabel}
                    methods={signInMethods}
                    // Only the next step stands out: not one that waits for another row, or may be done.
                    primary={
                      canStart &&
                      (provider.auth.status === "unauthenticated" ||
                        !isProviderSnapshotHealthy(provider))
                    }
                    pending={pending === "start"}
                    buttonRef={accountButtonRef}
                    disabled={startDisabled || !canStart}
                    onStart={startSignIn}
                  />
                </>
              ) : null}
            </>
          )
        }
      />
      {session !== null || keepTerminal ? (
        <Dialog
          open={session !== null}
          onOpenChange={(open) => {
            if (!open) closeDialog();
          }}
        >
          <WizardPopup
            keepMounted={keepTerminal}
            finalFocus={accountButtonRef}
            size={keepTerminal ? "wide" : "default"}
          >
            <WizardHeader
              title={
                <span className="flex min-w-0 items-center gap-2">
                  <ProviderInstanceIcon
                    driverKind={provider.driver}
                    displayName={name}
                    iconClassName="size-4"
                  />
                  <span className="truncate">
                    {usesCredentials
                      ? gt`Connect ${{ provider: name }}`
                      : gt`Sign in to ${{ provider: name }}`}
                  </span>
                </span>
              }
              description={
                sessionMethod ? (
                  <>
                    <span className="block">{sessionMethod}</span>
                    {signInPlace}
                  </>
                ) : (
                  signInPlace
                )
              }
            />
            <WizardPanel>
              <div className="grid gap-3 text-sm text-muted-foreground">
                <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-3">
                  {!active && pending === "start" ? (
                    <SignInStatus busy>
                      {usesCredentials ? gt`Connecting…` : gt`Starting sign-in…`}
                    </SignInStatus>
                  ) : active || !problem ? (
                    (address ?? status)
                  ) : null}
                  {active && url ? (
                    <div className="flex flex-wrap items-center gap-1.5">
                      <Button size="sm" disabled={disabled} onClick={() => void openBrowser()}>
                        <T>Open sign-in page</T>
                        {pending === "open" ? <Spinner aria-hidden /> : <ExternalLinkIcon />}
                      </Button>
                      <CopySignInLinkButton
                        url={url}
                        disabled={disabled}
                        onCopy={() => {
                          clearLinkError();
                          if (interaction?.type === "browser" && interaction.requiresConsent)
                            void send({ type: "browser", action: "accept" });
                        }}
                        onError={() => setLinkError(gt`Could not copy the sign-in link.`)}
                      />
                    </div>
                  ) : null}
                </div>
                {interaction?.type === "deviceCode" ? (
                  <div className="flex flex-wrap items-center gap-1.5 py-2 text-sm text-muted-foreground">
                    <p>
                      <T>
                        Enter code{" "}
                        <code className="select-all font-mono text-foreground">
                          <Var>{interaction.userCode}</Var>
                        </code>{" "}
                        in your browser.
                      </T>
                    </p>
                    <CopyIconButton
                      value={interaction.userCode}
                      label={gt`Copy code`}
                      target={{
                        target: "sign-in code",
                        unavailableMessage: msg(
                          "Clipboard API is unavailable while copying the sign-in code.",
                        ),
                        failureMessage: msg("Failed to copy the sign-in code to the clipboard."),
                      }}
                      disabled={disabled}
                      onCopy={clearLinkError}
                      onError={() => setLinkError(gt`Could not copy the sign-in code.`)}
                    />
                  </div>
                ) : null}
                {interaction?.type === "terminal" ? (
                  <div className="py-2">
                    <Suspense
                      fallback={
                        <p className="text-xs text-muted-foreground">
                          <T>Loading sign-in terminal…</T>
                        </p>
                      }
                    >
                      <ProviderAuthTerminal
                        key={`${auth?.flowId}:${interaction.id}`}
                        output={interaction.output}
                        outputOffset={interaction.outputOffset}
                        onResponse={(response) => {
                          if (readOnly || !auth?.flowId) return;
                          for (
                            let offset = 0;
                            offset < Math.max(1, response.data.length);
                            offset += 4_096
                          ) {
                            terminalQueue.current.push({
                              instanceId,
                              flowId: auth.flowId,
                              interactionId: interaction.id,
                              response: {
                                ...response,
                                data: response.data.slice(offset, offset + 4_096),
                              },
                            });
                          }
                          if (terminalSending.current) return;
                          terminalSending.current = true;
                          void (async () => {
                            while (terminalQueue.current.length > 0) {
                              const input = terminalQueue.current.shift()!;
                              const result = await respond({ environmentId, input });
                              if (result._tag !== "Success") {
                                // A sign-in started since then shares this queue, and its input still goes out.
                                terminalQueue.current = terminalQueue.current.filter(
                                  (queued) => queued.flowId !== input.flowId,
                                );
                                if (!isAtomCommandInterrupted(result))
                                  setError({
                                    signedIn,
                                    from: { ...auth, flowId: input.flowId },
                                    message: gt`The provider sign-in terminal is no longer available.`,
                                  });
                              }
                            }
                          })()
                            .catch(() => {
                              terminalQueue.current = [];
                              setError({
                                signedIn,
                                from: auth,
                                message: gt`Could not send input to the provider sign-in terminal.`,
                              });
                            })
                            .finally(() => {
                              terminalSending.current = false;
                            });
                        }}
                      />
                    </Suspense>
                  </div>
                ) : null}
                {interaction?.type === "credentials" ? (
                  <ProviderAuthCredentialsForm
                    key={draftId}
                    fields={interaction.fields}
                    disabled={disabled}
                    onSubmit={(credentials) => send({ type: "credentials", values: credentials })}
                  />
                ) : null}
                {interaction?.type === "plaintextStorage" ? (
                  <div className="grid gap-2 py-2 text-sm text-muted-foreground">
                    <p dir={textDirection(storageQuestion)}>{storageQuestion}</p>
                    <ProviderAuthPlaintextChoice
                      size="sm"
                      disabled={disabled}
                      onChoose={(allow) => send({ type: "plaintextStorage", allow })}
                    />
                  </div>
                ) : null}
                {url &&
                (interaction?.type === "browser" ? interaction.acceptsCallback : !interaction) ? (
                  <form
                    className="grid gap-2 py-2 text-sm leading-normal"
                    onSubmit={(event) => {
                      event.preventDefault();
                      if (!auth?.flowId || !values.callback?.trim()) return;
                      void run("callback", () =>
                        complete({
                          environmentId,
                          input: {
                            instanceId,
                            flowId: auth.flowId!,
                            callbackUrl: values.callback!,
                          },
                        }),
                      ).then((sent) => {
                        if (sent) setDraft({ id: "", values: {} });
                      });
                    }}
                  >
                    <label className="grid gap-1">
                      {/* Claude Code's remote sign-in ends on claude.ai's code page, not a localhost URL. */}
                      {provider.driver === "claudeAgent" ? (
                        gt`Paste the code`
                      ) : (
                        <T>If the final localhost page does not load, paste its full URL here.</T>
                      )}
                      <Input
                        size="sm"
                        id={`provider-callback-${instanceId}`}
                        type={provider.driver === "claudeAgent" ? "password" : "url"}
                        autoComplete="off"
                        value={values.callback ?? ""}
                        disabled={disabled}
                        maxLength={16_384}
                        onChange={(event) => updateDraft("callback", event.target.value)}
                      />
                    </label>
                    <Button
                      type="submit"
                      size="sm"
                      variant="outline"
                      className="w-fit"
                      disabled={disabled || !values.callback?.trim()}
                    >
                      {pending === "callback" ? <Spinner aria-hidden /> : null}
                      <T>Continue</T>
                    </Button>
                  </form>
                ) : null}
                {problem ? (
                  <Alert variant="error">
                    <AlertDescription className="[overflow-wrap:anywhere]">
                      {problem}
                    </AlertDescription>
                  </Alert>
                ) : null}
              </div>
            </WizardPanel>
            <WizardFooter
              leading={
                active && auth?.flowId ? (
                  <Button size="sm" variant="ghost" disabled={disabled} onClick={cancelSignIn}>
                    {pending === "cancel" ? <Spinner aria-hidden /> : null}
                    <T>Cancel sign-in</T>
                  </Button>
                ) : null
              }
            >
              {showSignedIn ? (
                <Button size="sm" onClick={closeDialog}>
                  <T>Done</T>
                </Button>
              ) : (
                <>
                  <Button size="sm" variant="outline" onClick={closeDialog}>
                    <T>Close</T>
                  </Button>
                  {/* The row asks again where it is not known which of several ways failed. */}
                  {!active &&
                  !pending &&
                  canAuthenticate &&
                  canStart &&
                  session &&
                  (session.methodId !== null || methods.length <= 1) ? (
                    <Button
                      size="sm"
                      disabled={disabled || !auth}
                      onClick={() => startSignIn(session.methodId ?? undefined)}
                    >
                      {startLabel}
                    </Button>
                  ) : null}
                </>
              )}
            </WizardFooter>
          </WizardPopup>
        </Dialog>
      ) : null}
    </>
  );
}

/** An account's address, blurred until it is clicked. */
export function AccountEmail({ email }: { readonly email: string }) {
  const gt = useGT();
  return (
    <RedactedSensitiveText
      key={email}
      value={email}
      ariaLabel={gt`Toggle account email visibility`}
      revealTooltip={gt`Click to reveal email`}
      hideTooltip={gt`Click to hide email`}
      className="max-w-full truncate"
    />
  );
}

/** What a sign-in is doing, with a spinner while it waits on the environment or the browser. */
export function SignInStatus({
  busy,
  children,
}: {
  readonly busy: boolean;
  readonly children: ReactNode;
}) {
  return (
    <span role="status" className="flex items-start gap-1.5">
      {busy ? <Spinner size="xs" aria-hidden className="mt-0.75 shrink-0" /> : null}
      <span className="min-w-0">{children}</span>
    </span>
  );
}

/** For a browser other than the one "Open sign-in page" would use. */
export function CopySignInLinkButton({
  url,
  ...props
}: {
  readonly url: string;
  readonly disabled?: boolean;
  readonly onCopy?: () => void;
  readonly onError: () => void;
}) {
  const gt = useGT();
  return (
    <CopyIconButton
      {...props}
      value={url}
      label={gt`Copy sign-in link`}
      target={{
        target: "Provider sign-in link",
        unavailableMessage: msg(
          "Clipboard API is unavailable while copying Provider sign-in link.",
        ),
        failureMessage: msg("Failed to copy Provider sign-in link to the clipboard."),
      }}
    />
  );
}

function CopyIconButton({
  value,
  label: copyLabel,
  target,
  disabled = false,
  onCopy,
  onError,
}: {
  readonly value: string;
  readonly label: string;
  readonly target: ClipboardTarget;
  readonly disabled?: boolean;
  readonly onCopy?: () => void;
  readonly onError: () => void;
}) {
  const gt = useGT();
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    target,
    onCopy: () => onCopy?.(),
    onError,
  });
  const label = isCopied ? gt`Copied` : copyLabel;
  return (
    <SharedTooltipTrigger
      render={
        <Button
          aria-label={label}
          size="icon-sm"
          variant="ghost-muted"
          disabled={disabled}
          // Copy during the click to retain clipboard activation; consent must still be
          // recorded before use.
          onClick={() => copyToClipboard(value, undefined)}
        >
          {isCopied ? <CheckIcon /> : <CopyIcon />}
        </Button>
      }
      label={label}
    />
  );
}

/** Starts a sign-in, asking how first when the provider offers several ways. */
function StartSignInButton({
  label,
  methods,
  primary,
  pending,
  buttonRef,
  disabled,
  onStart,
}: {
  readonly buttonRef: Ref<HTMLButtonElement>;
  readonly label: string;
  readonly methods: ReadonlyArray<ProviderAuthMethod>;
  readonly primary: boolean;
  readonly pending: boolean;
  readonly disabled: boolean;
  readonly onStart: (methodId?: string) => void;
}) {
  const gt = useGT();
  const variant = primary ? "default" : "outline";
  if (methods.length <= 1) {
    return (
      <Button
        ref={buttonRef}
        size="sm"
        variant={variant}
        disabled={disabled}
        onClick={() => onStart()}
      >
        {pending ? <Spinner aria-hidden /> : null}
        {label}
      </Button>
    );
  }
  return (
    <Menu>
      <MenuTrigger
        ref={buttonRef}
        disabled={disabled}
        render={<Button size="sm" variant={variant} />}
      >
        {label}
        {pending ? <Spinner aria-hidden /> : <ChevronDownIcon />}
      </MenuTrigger>
      <MenuPopup align="end" className="max-w-72">
        <SignInMethodItems label={gt`Sign in with`} methods={methods} onStart={onStart} />
      </MenuPopup>
    </Menu>
  );
}

function SignInMethodItems({
  label,
  methods,
  onStart,
}: {
  readonly label: string;
  readonly methods: ReadonlyArray<ProviderAuthMethod>;
  readonly onStart: (methodId: string) => void;
}) {
  return (
    <MenuGroup>
      <MenuGroupLabel>{label}</MenuGroupLabel>
      {methods.map((method) => (
        <MenuItem key={method.id} onClick={() => onStart(method.id)}>
          <span className="min-w-0">
            {method.name}
            {method.description ? (
              <span className="block text-xs text-pretty text-muted-foreground">
                {method.description}
              </span>
            ) : null}
          </span>
        </MenuItem>
      ))}
    </MenuGroup>
  );
}

/** Switches or signs out of the account that is signed in. */
export function ProviderAccountMenu({
  switchLabel,
  methods = [],
  signInKey,
  pending,
  buttonRef,
  disabled,
  signOutDisabled = disabled,
  onSwitch,
  onSignOut,
  signOutBlocked = null,
}: {
  /** Null where another account can't be chosen. */
  readonly switchLabel: string | null;
  readonly methods?: ReadonlyArray<ProviderAuthMethod>;
  readonly signInKey?: SignInKeyChoice | undefined;
  readonly pending: boolean;
  readonly buttonRef?: Ref<HTMLButtonElement>;
  readonly disabled: boolean;
  readonly signOutDisabled?: boolean;
  readonly onSwitch: (methodId?: string) => void;
  readonly onSignOut: (() => void) | null;
  /** Why a sign-out that is missing here is, which shows it disabled. */
  readonly signOutBlocked?: string | null;
}) {
  const gt = useGT();
  if (switchLabel === null && onSignOut === null) return null;
  if (
    switchLabel === null ||
    (onSignOut === null && signOutBlocked === null && methods.length <= 1 && !signInKey)
  ) {
    return (
      <Button
        ref={buttonRef}
        size="sm"
        variant="outline"
        disabled={switchLabel === null ? signOutDisabled : disabled}
        onClick={() => (switchLabel === null ? onSignOut?.() : onSwitch())}
      >
        {pending ? <Spinner aria-hidden /> : null}
        {switchLabel ?? gt`Sign out`}
      </Button>
    );
  }
  return (
    <Menu>
      <MenuTrigger
        ref={buttonRef}
        disabled={disabled && signOutDisabled}
        render={<Button size="sm" variant="outline" aria-label={gt`Manage account`} />}
      >
        {gt({ context: "button, opens a menu for the signed-in account" })`Manage`}
        {pending ? <Spinner aria-hidden /> : <ChevronDownIcon />}
      </MenuTrigger>
      <MenuPopup align="end" className="max-w-72">
        {methods.length > 1 ? (
          <SignInMethodItems label={switchLabel} methods={methods} onStart={onSwitch} />
        ) : (
          <MenuItem disabled={disabled} onClick={() => onSwitch()}>
            {switchLabel}
          </MenuItem>
        )}
        {signInKey ? <MenuItem onClick={signInKey.onUse}>{signInKey.action}</MenuItem> : null}
        {onSignOut ? (
          <>
            <MenuSeparator />
            <MenuItem variant="destructive" disabled={signOutDisabled} onClick={onSignOut}>
              {gt`Sign out`}
            </MenuItem>
          </>
        ) : signOutBlocked ? (
          <>
            <MenuSeparator />
            <SharedTooltipTrigger
              label={signOutBlocked}
              side="bottom"
              disabled={false}
              render={
                <MenuItem
                  variant="destructive"
                  className="data-disabled:pointer-events-auto"
                  disabled
                >
                  {gt`Sign out`}
                </MenuItem>
              }
            />
          </>
        ) : null}
      </MenuPopup>
    </Menu>
  );
}

/** Whether the provider may save the sign-in in a file without encryption. */
export function ProviderAuthPlaintextChoice({
  size,
  disabled,
  onChoose,
}: {
  readonly size: "xs" | "sm";
  readonly disabled: boolean;
  // The clicked button shows progress until the promise it returns settles.
  readonly onChoose: (allow: boolean) => unknown;
}) {
  const [choosing, setChoosing] = useState<boolean | null>(null);
  const choose = async (allow: boolean) => {
    setChoosing(allow);
    await onChoose(allow);
    setChoosing(null);
  };
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button size={size} variant="outline" disabled={disabled} onClick={() => void choose(true)}>
        {choosing === true ? <Spinner aria-hidden /> : null}
        <T>Save without encryption</T>
      </Button>
      <Button size={size} variant="ghost" disabled={disabled} onClick={() => void choose(false)}>
        {choosing === false ? <Spinner aria-hidden /> : null}
        <T>Don't save</T>
      </Button>
    </div>
  );
}

type CredentialsInteraction = Extract<ProviderAuthInteraction, { type: "credentials" }>;

/**
 * The fields a provider asks for to sign in, such as an API key. Mount it with a key per
 * interaction so a new request starts empty. `onSubmit` resolves true once the provider took
 * the values, which clears the form.
 */
export function ProviderAuthCredentialsForm({
  fields,
  disabled,
  submitLabel,
  onSubmit,
}: {
  readonly fields: CredentialsInteraction["fields"];
  readonly disabled: boolean;
  // Defaults to Connect.
  readonly submitLabel?: string;
  readonly onSubmit: (values: Record<string, string>) => Promise<boolean>;
}) {
  const [values, setValues] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);
  return (
    <form
      className="grid gap-2 py-2 text-sm leading-normal"
      onSubmit={(event) => {
        event.preventDefault();
        setSubmitting(true);
        void onSubmit(values).then((sent) => {
          setSubmitting(false);
          if (sent) setValues({});
        });
      }}
    >
      {fields.map((field) => (
        <label key={field.name} className="grid gap-1">
          {field.label}
          <Input
            size="sm"
            type={field.secret ? "password" : "text"}
            autoComplete="off"
            value={values[field.name] ?? ""}
            disabled={disabled}
            maxLength={16_384}
            onChange={(event) => setValues({ ...values, [field.name]: event.target.value })}
          />
        </label>
      ))}
      <Button type="submit" size="sm" className="w-fit" disabled={disabled}>
        {submitting ? <Spinner aria-hidden /> : null}
        {submitLabel ?? <T>Connect</T>}
      </Button>
    </form>
  );
}

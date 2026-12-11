import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { m } from "~/i18n/messages";
import {
  isAtomCommandInterrupted,
  settlePromise,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import type {
  EnvironmentId,
  ProviderAuthInteraction,
  ProviderAuthRespondInput,
  ProviderAuthResponse,
  ProviderInstanceId,
  ServerProvider,
} from "@t3tools/contracts";
import { msg, T, useGT, useMessages } from "gt-react";
import { CheckIcon, CopyIcon, ExternalLinkIcon } from "lucide-react";
import { lazy, Suspense, useId, useRef, useState } from "react";

import { isWebUrl } from "../../browser/webUrl";
import { writeTextToClipboard } from "../../hooks/useCopyToClipboard";
import { ensureLocalApi } from "../../localApi";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { Alert, AlertDescription } from "../ui/alert";
import { Button } from "../ui/button";
import { Dialog } from "../ui/dialog";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { Spinner } from "../ui/spinner";
import { Text } from "../ui/text";
import { WizardFooter, WizardHeader, WizardPanel, WizardPopup } from "../ui/wizard";
import { providerClients } from "./providerDriverMeta";
import { RedactedSensitiveText } from "./RedactedSensitiveText";
import { readProviderAuthCallbackMode } from "./providerSignInRouting";
import { SettingsRow } from "./settingsLayout";

const ProviderAuthTerminal = lazy(() => import("./ProviderAuthTerminal"));

interface ProviderSignInSession {
  readonly mode: "sign-in" | "change-account";
  readonly sawActive: boolean;
}

export function ProviderAuthenticationSection({
  environmentId,
  environmentLabel,
  instanceId,
  provider,
  readOnly,
  presentation = "settings",
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly instanceId: ProviderInstanceId;
  readonly provider: ServerProvider;
  readonly readOnly: boolean;
  /** "settings" renders a quiet SettingsRow + modal dialog; "inline" renders the flow directly inside a wizard. */
  readonly presentation?: "settings" | "inline";
}) {
  const gt = useGT();
  const callbackFormId = useId();
  const methodSelectId = useId();
  const target = { environmentId, input: { instanceId } };
  const query = useEnvironmentQuery(serverEnvironment.providerAuthState(target), useMessages());
  const commands = { reportFailure: false, reportDefect: false };
  const start = useAtomCommand(serverEnvironment.startProviderAuth, commands);
  const respond = useAtomCommand(serverEnvironment.respondProviderAuth, commands);
  const complete = useAtomCommand(serverEnvironment.completeProviderAuth, commands);
  const cancel = useAtomCommand(serverEnvironment.cancelProviderAuth, commands);
  const logout = useAtomCommand(serverEnvironment.logoutProviderAuth, commands);
  const [methodId, setMethodId] = useState("");
  const [draft, setDraft] = useState({ id: "", values: {} as Record<string, string> });
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [dialogSession, setDialogSession] = useState<ProviderSignInSession | null>(null);
  const pendingRef = useRef(false);
  const terminalQueue = useRef<ProviderAuthRespondInput[]>([]);
  const terminalSending = useRef(false);

  const auth = query.data;
  const interaction = auth?.interaction;
  const active =
    auth?.phase === "starting" || auth?.phase === "waiting" || auth?.phase === "verifying";
  if (dialogSession !== null && !dialogSession.sawActive && active) {
    setDialogSession({ ...dialogSession, sawActive: true });
  }
  const signedIn =
    provider.auth.status === "authenticated" ||
    (provider.auth.status === "unknown" && auth?.phase === "succeeded");
  const isDiscovering =
    provider.driver === "acpRegistry" &&
    !active &&
    !signedIn &&
    !query.error &&
    auth?.methods === undefined;
  const needsExternalSetup =
    !active &&
    !signedIn &&
    (provider.setup?.canAuthenticate === false ||
      (provider.driver === "acpRegistry" && auth?.methods?.length === 0));
  const usesCredentials =
    provider.driver === "antigravity" &&
    (provider.auth.type === "gemini-api-key" || provider.auth.type === "agent-platform");
  const providerLabel =
    provider.displayName?.trim() ||
    providerClients.get(provider.driver)?.label ||
    String(provider.driver);
  const hasMultipleMethods = (auth?.methods?.length ?? 0) > 1;
  const selectedMethodId = auth?.methods?.some((method) => method.id === methodId) ? methodId : "";
  const selectedMethodName =
    auth?.methods?.find((method) => method.id === selectedMethodId)?.name ?? gt`Provider default`;
  const statusMessage = auth?.phase === "failed" ? auth.message : null;
  const disabled = readOnly || pending || query.error !== null || isDiscovering;
  const canStart =
    !active &&
    !needsExternalSetup &&
    provider.setup?.canAuthenticate !== false &&
    provider.enabled &&
    provider.installed &&
    auth !== null;
  const draftId = `${auth?.flowId ?? ""}:${interaction?.id ?? ""}`;
  const values = draft.id === draftId ? draft.values : {};
  const url =
    interaction?.type === "browser" || interaction?.type === "deviceCode"
      ? interaction.url
      : auth?.authorizationUrl;
  const acceptsCallback =
    Boolean(url) &&
    (interaction?.type === "browser" ? Boolean(interaction.acceptsCallback) : !interaction);

  const accountDescription = active
    ? auth?.phase === "starting"
      ? (auth.message ?? (usesCredentials ? gt`Connecting…` : gt`Starting sign-in…`))
      : auth?.phase === "verifying"
        ? usesCredentials
          ? gt`Checking credentials and loading models…`
          : gt`Checking your account…`
        : interaction?.type === "terminal"
          ? gt`Complete sign-in in the terminal.`
          : interaction?.type === "credentials" && !url
            ? gt`Enter your credentials to continue.`
            : gt`Finish signing in in your browser.`
    : signedIn
      ? gt`Signed in.`
      : isDiscovering
        ? gt`Discovering sign-in methods…`
        : needsExternalSetup
          ? gt`No in-app sign-in advertised. Follow the provider's docs to finish setup.`
          : usesCredentials
            ? gt`Connect on ${{ environment: environmentLabel }} to load models.`
            : gt`Sign in on ${{ environment: environmentLabel }}.`;

  const startActionLabel = signedIn
    ? gt`Change account`
    : auth?.phase === "failed" || auth?.phase === "cancelled"
      ? usesCredentials
        ? gt`Retry connection`
        : gt`Retry sign-in`
      : usesCredentials
        ? gt`Connect`
        : gt`Sign in`;

  async function run(command: () => Promise<AtomCommandResult<unknown, unknown>>) {
    if (pendingRef.current) return false;
    pendingRef.current = true;
    setPending(true);
    setError(null);
    let succeeded = false;
    const settled = await settlePromise(command);
    if (settled._tag === "Failure") {
      setError(gt`Provider sign-in failed. Try again.`);
    } else {
      const result = settled.value;
      if (result._tag === "Success") succeeded = true;
      else if (!isAtomCommandInterrupted(result)) {
        const failure = squashAtomCommandFailure(result);
        setError(
          failure instanceof Error
            ? (thrownErrorMessage(failure, m) ?? failure.message)
            : gt`Provider sign-in failed. Try again.`,
        );
      }
    }
    pendingRef.current = false;
    setPending(false);
    return succeeded;
  }

  function startAuthFlow() {
    return run(() =>
      start({
        environmentId,
        input: {
          instanceId,
          callbackMode: readProviderAuthCallbackMode(environmentId),
          ...(selectedMethodId ? { methodId: selectedMethodId } : {}),
        },
      }),
    );
  }

  function cancelAuthFlow() {
    if (!auth?.flowId) return Promise.resolve(false);
    return run(() => cancel({ environmentId, input: { instanceId, flowId: auth.flowId! } }));
  }

  function send(response: ProviderAuthResponse) {
    if (!auth?.flowId || !interaction) return Promise.resolve(false);
    return run(() =>
      respond({
        environmentId,
        input: { instanceId, flowId: auth.flowId!, interactionId: interaction.id, response },
      }),
    );
  }

  async function openBrowser() {
    if (!url || readOnly) return;
    if (!isWebUrl(url)) {
      setError(gt`This sign-in link is not a web address, so it was not opened.`);
      return;
    }
    const requiresConsent = interaction?.type === "browser" && interaction.requiresConsent;
    // Reserve tabs before awaiting consent; browsers block later opens.
    const pendingWindow =
      requiresConsent && !window.desktopBridge ? window.open("", "_blank") : null;
    if (pendingWindow) pendingWindow.opener = null;
    const outcome = await settlePromise(async () => {
      if (requiresConsent && !(await send({ type: "browser", action: "accept" }))) {
        pendingWindow?.close();
        return false;
      }
      if (pendingWindow) pendingWindow.location.href = url;
      else await ensureLocalApi().shell.openExternal(url);
      return true;
    });
    if (outcome._tag === "Failure") {
      pendingWindow?.close();
      setError(gt`Could not open the sign-in page. Copy the link and open it in your browser.`);
      return;
    }
    if (outcome.value) setError(null);
  }

  function copySignInLink() {
    if (!url) return;
    // Copy during the click to retain clipboard activation; consent must still be recorded before use.
    const copied = writeTextToClipboard(url, {
      target: "Provider sign-in link",
      unavailableMessage: msg("Clipboard API is unavailable while copying Provider sign-in link."),
      failureMessage: msg("Failed to copy Provider sign-in link to the clipboard."),
    });
    void (async () => {
      await copied;
      if (interaction?.type === "browser" && interaction.requiresConsent) {
        await send({ type: "browser", action: "accept" });
      }
    })().catch(() => setError(gt`Could not copy the sign-in link.`));
  }

  function copyUserCode(code: string) {
    void writeTextToClipboard(code, {
      target: "Sign-in code",
      unavailableMessage: msg("Clipboard API is unavailable while copying Sign-in code."),
      failureMessage: msg("Failed to copy Sign-in code to the clipboard."),
    }).catch(() => setError(gt`Could not copy the sign-in code.`));
  }

  function updateDraft(name: string, value: string) {
    setDraft({ id: draftId, values: { ...values, [name]: value } });
  }

  function submitCallbackUrl() {
    if (!auth?.flowId || !values.callback?.trim()) return;
    void run(() =>
      complete({
        environmentId,
        input: { instanceId, flowId: auth.flowId!, callbackUrl: values.callback! },
      }),
    ).then((sent) => {
      if (sent) setDraft({ id: "", values: {} });
    });
  }

  function openSignInDialog() {
    const mode = signedIn ? "change-account" : "sign-in";
    setError(null);
    setDialogSession({ mode, sawActive: false });
    if (!hasMultipleMethods && canStart) {
      void startAuthFlow();
    }
  }

  function confirmSignOut() {
    void ensureLocalApi()
      .dialogs.confirm(
        gt`Sign out of ${{ provider: providerLabel }} on ${{ environment: environmentLabel }}? This stops running threads that share this sign-in. Thread history is kept.`,
      )
      .then((confirmed) => {
        if (confirmed) void run(() => logout(target));
      });
  }

  const emailDisplay = provider.auth.email?.trim() ? (
    <T>
      Signed in as{" "}
      <RedactedSensitiveText
        key={provider.auth.email}
        value={provider.auth.email}
        ariaLabel={gt`Toggle account email visibility`}
        revealTooltip={gt`Click to reveal email`}
        hideTooltip={gt`Click to hide email`}
        className="max-w-full truncate"
      />
    </T>
  ) : null;

  // A failed or cancelled account change leaves the old account signed in; it is not a success.
  const showSignedInConfirmation =
    signedIn &&
    !active &&
    (dialogSession?.mode !== "change-account" ||
      (dialogSession.sawActive && auth?.phase !== "failed" && auth?.phase !== "cancelled"));
  const effectiveError = error ?? query.error ?? (!active ? statusMessage : null);

  const methodPicker = hasMultipleMethods ? (
    <div className="grid gap-1.5">
      <label htmlFor={methodSelectId} className="text-label text-foreground">
        <T>Sign-in method</T>
      </label>
      <Select
        value={selectedMethodId}
        disabled={disabled}
        onValueChange={(value) => setMethodId(value ?? "")}
      >
        <SelectTrigger
          id={methodSelectId}
          variant="well"
          size="compact"
          aria-label={gt`Sign-in method`}
          className="w-full"
        >
          <SelectValue>{selectedMethodName}</SelectValue>
        </SelectTrigger>
        <SelectPopup align="start" alignItemWithTrigger={false}>
          <SelectItem value="">
            <T>Provider default</T>
          </SelectItem>
          {auth?.methods?.map((method) => (
            <SelectItem key={method.id} value={method.id}>
              {method.name}
            </SelectItem>
          ))}
        </SelectPopup>
      </Select>
    </div>
  ) : null;

  const hasCredentialValue =
    interaction?.type === "credentials" &&
    interaction.fields.some((field) => Boolean(values[field.name]?.trim()));
  const signInUrlActions = url ? (
    <div className="flex flex-wrap items-center gap-2">
      <Button
        size="sm"
        variant={hasCredentialValue ? "secondary" : "default"}
        disabled={disabled}
        onClick={() => void openBrowser()}
      >
        <ExternalLinkIcon aria-hidden />
        <T>Open browser</T>
      </Button>
      <Button
        aria-label={gt`Copy sign-in link`}
        size="sm"
        variant="secondary"
        disabled={disabled}
        onClick={copySignInLink}
      >
        <CopyIcon aria-hidden />
        <T>Copy link</T>
      </Button>
    </div>
  ) : null;

  const flowBody = (
    <div className="space-y-3">
      {showSignedInConfirmation ? (
        <div className="flex items-start justify-between gap-3 rounded-card surface-card p-4">
          <div className="flex min-w-0 items-start gap-3">
            <span
              aria-hidden
              className="mt-0.5 inline-flex size-5 shrink-0 items-center justify-center rounded-full bg-success-tint text-success-foreground"
            >
              <CheckIcon className="size-3.5" />
            </span>
            <div className="min-w-0 space-y-0.5">
              <Text variant="label" tone="strong" render={<p role="status" />}>
                {gt`Signed in.`}
              </Text>
              <p className="text-meta text-muted-foreground">
                {emailDisplay ?? gt`Connected on ${{ environment: environmentLabel }}.`}
              </p>
            </div>
          </div>
          {presentation === "inline" ? (
            <div className="flex shrink-0 items-center gap-1.5">
              {provider.setup?.canAuthenticate !== false ? (
                <Button
                  size="xs"
                  variant="secondary"
                  disabled={disabled || !canStart}
                  onClick={() => void startAuthFlow()}
                >
                  <T>Change account</T>
                </Button>
              ) : null}
              {(provider.auth.canLogout ?? provider.setup?.canAuthenticate) ? (
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={disabled || !auth}
                  onClick={confirmSignOut}
                >
                  <T>Sign out</T>
                </Button>
              ) : null}
            </div>
          ) : null}
        </div>
      ) : (pending && !active) || auth?.phase === "starting" || auth?.phase === "verifying" ? (
        <div className="rounded-card surface-card p-4">
          <div role="status" className="flex items-center gap-3">
            <Spinner size="sm" tone="muted" />
            <div className="min-w-0 space-y-0.5">
              <Text variant="label" tone="strong" render={<p />}>
                {auth?.phase === "verifying"
                  ? usesCredentials
                    ? gt`Checking credentials and loading models…`
                    : gt`Checking your account…`
                  : usesCredentials
                    ? gt`Connecting…`
                    : gt`Starting sign-in…`}
              </Text>
              {auth?.message && active ? (
                <p className="text-meta text-muted-foreground [overflow-wrap:anywhere]">
                  {auth.message}
                </p>
              ) : null}
            </div>
          </div>
        </div>
      ) : active && interaction?.type === "terminal" ? (
        <div className="space-y-3 rounded-card surface-card p-4">
          <p role="status" className="text-meta text-muted-foreground">
            <T>Complete sign-in in the terminal below.</T>
          </p>
          {signInUrlActions}
          <Suspense
            fallback={
              <p className="text-meta text-muted-foreground">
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
                for (let offset = 0; offset < Math.max(1, response.data.length); offset += 4_096) {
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
                      terminalQueue.current = [];
                      if (!isAtomCommandInterrupted(result)) {
                        setError(gt`The provider sign-in terminal is no longer available.`);
                      }
                      break;
                    }
                  }
                })()
                  .catch(() => {
                    terminalQueue.current = [];
                    setError(gt`Could not send input to the provider sign-in terminal.`);
                  })
                  .finally(() => {
                    terminalSending.current = false;
                  });
              }}
            />
          </Suspense>
        </div>
      ) : active && interaction?.type === "credentials" ? (
        <div className="space-y-4 rounded-card surface-card p-4">
          {url ? (
            <div className="space-y-3">
              <div className="space-y-1">
                <Text variant="label" tone="strong" render={<p role="status" />}>
                  {gt`Finish signing in in your browser.`}
                </Text>
                <p className="text-meta text-muted-foreground [overflow-wrap:anywhere]">
                  {auth.message ? (
                    auth.message
                  ) : (
                    <T>Approve access in your browser, then return here to continue.</T>
                  )}
                </p>
              </div>
              {signInUrlActions}
            </div>
          ) : null}
          <form
            className={url ? "grid gap-3 border-t border-divider pt-4" : "grid gap-3"}
            onSubmit={(event) => {
              event.preventDefault();
              void send({ type: "credentials", values }).then((sent) => {
                if (sent) setDraft({ id: "", values: {} });
              });
            }}
          >
            {!url ? (
              <p role="status" className="text-meta text-muted-foreground [overflow-wrap:anywhere]">
                {auth.message ? auth.message : <T>Enter your credentials below.</T>}
              </p>
            ) : null}
            {interaction.fields.map((field) => (
              <label key={field.name} className="grid gap-1.5 text-label text-foreground">
                {field.label}
                <Input
                  size="sm"
                  type={field.secret ? "password" : "text"}
                  autoComplete="off"
                  value={values[field.name] ?? ""}
                  disabled={disabled}
                  maxLength={16_384}
                  onChange={(event) => updateDraft(field.name, event.target.value)}
                />
              </label>
            ))}
            <div className="flex justify-end pt-1">
              <Button
                type="submit"
                size="sm"
                variant={url && !hasCredentialValue ? "secondary" : "default"}
                disabled={disabled}
              >
                <T>Connect</T>
              </Button>
            </div>
          </form>
        </div>
      ) : active && interaction?.type === "deviceCode" ? (
        <div className="space-y-4 rounded-card surface-card p-4">
          <p role="status" className="text-body text-muted-foreground">
            <T>Enter this code in your browser to finish signing in.</T>
          </p>
          <div className="flex items-center justify-between gap-3 rounded-control surface-well px-3.5 py-2.5">
            <code className="select-all font-mono text-title tracking-wider text-strong-foreground">
              {interaction.userCode}
            </code>
            <Button
              size="xs"
              variant="secondary"
              disabled={disabled}
              onClick={() => copyUserCode(interaction.userCode)}
            >
              <CopyIcon aria-hidden />
              <T>Copy code</T>
            </Button>
          </div>
          {signInUrlActions}
        </div>
      ) : active && url ? (
        <div className="space-y-4 rounded-card surface-card p-4">
          <div className="space-y-1">
            <Text variant="label" tone="strong" render={<p role="status" />}>
              {gt`Finish signing in in your browser.`}
            </Text>
            <p className="text-meta text-muted-foreground">
              <T>Approve access in your browser, then return here to continue.</T>
            </p>
          </div>
          {signInUrlActions}
          {acceptsCallback ? (
            <form
              id={callbackFormId}
              className="grid gap-2 border-t border-divider pt-4"
              onSubmit={(event) => {
                event.preventDefault();
                submitCallbackUrl();
              }}
            >
              <label
                htmlFor={`provider-callback-${instanceId}`}
                className="text-meta text-muted-foreground"
              >
                {/* Claude Code's remote sign-in ends on claude.ai's code page, not a localhost URL. */}
                {provider.driver === "claudeAgent" ? (
                  gt`Paste the code`
                ) : (
                  <T>If the final localhost page does not load, paste its full URL here.</T>
                )}
              </label>
              <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                <Input
                  size="sm"
                  id={`provider-callback-${instanceId}`}
                  className="min-w-0 flex-1"
                  type={provider.driver === "claudeAgent" ? "password" : "url"}
                  autoComplete="off"
                  spellCheck={false}
                  placeholder={
                    provider.driver === "claudeAgent" ? undefined : "http://127.0.0.1:..."
                  }
                  value={values.callback ?? ""}
                  disabled={disabled}
                  maxLength={16_384}
                  onChange={(event) => updateDraft("callback", event.target.value)}
                />
                <Button
                  type="submit"
                  size="sm"
                  variant="secondary"
                  disabled={disabled || !values.callback?.trim()}
                >
                  <T>Continue</T>
                </Button>
              </div>
            </form>
          ) : null}
        </div>
      ) : (
        <div className="space-y-3 rounded-card surface-card p-4">
          <div className="flex flex-wrap items-start justify-between gap-3">
            <div className="min-w-0 flex-1 space-y-0.5">
              <Text variant="label" tone="strong" render={<p />}>
                {gt`Account`}
              </Text>
              <p role="status" className="text-meta text-muted-foreground">
                {accountDescription}
              </p>
            </div>
            {presentation === "inline" ? (
              needsExternalSetup && provider.setup?.documentationUrl ? (
                <Button
                  size="sm"
                  variant="secondary"
                  render={
                    <a href={provider.setup.documentationUrl} target="_blank" rel="noreferrer" />
                  }
                >
                  <T>Open docs</T>
                </Button>
              ) : !needsExternalSetup && provider.setup?.canAuthenticate !== false ? (
                <Button
                  size="sm"
                  disabled={disabled || !canStart}
                  onClick={() => void startAuthFlow()}
                >
                  {startActionLabel}
                </Button>
              ) : null
            ) : null}
          </div>
          {!active ? methodPicker : null}
        </div>
      )}

      {presentation === "inline" && active && auth?.flowId ? (
        <div className="flex justify-end">
          <Button
            size="sm"
            variant="ghost-muted"
            aria-label={gt`Cancel sign-in`}
            disabled={disabled}
            onClick={() => void cancelAuthFlow()}
          >
            <T>Cancel sign-in</T>
          </Button>
        </div>
      ) : null}

      {effectiveError ? (
        <Alert variant="error">
          <AlertDescription>{effectiveError}</AlertDescription>
        </Alert>
      ) : null}
    </div>
  );

  if (presentation === "inline") {
    return flowBody;
  }

  return (
    <>
      <SettingsRow
        title={gt`Account`}
        description={
          signedIn && !active && emailDisplay ? (
            <span>{emailDisplay}</span>
          ) : (
            <span role="status">{accountDescription}</span>
          )
        }
        status={
          dialogSession === null && effectiveError ? (
            <p role="alert" className="text-destructive-foreground [overflow-wrap:anywhere]">
              {effectiveError}
            </p>
          ) : undefined
        }
        control={
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            {needsExternalSetup && provider.setup?.documentationUrl ? (
              <Button
                size="sm"
                variant="secondary"
                render={
                  <a href={provider.setup.documentationUrl} target="_blank" rel="noreferrer" />
                }
              >
                <T>Open docs</T>
              </Button>
            ) : active && auth?.flowId ? (
              <>
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={disabled}
                  onClick={() => {
                    setError(null);
                    // Resuming keeps the account-change context, so a later failure offers a retry.
                    setDialogSession({
                      mode: signedIn ? "change-account" : "sign-in",
                      sawActive: true,
                    });
                  }}
                >
                  <T>Continue sign-in</T>
                </Button>
                <Button
                  size="sm"
                  variant="ghost-muted"
                  aria-label={gt`Cancel sign-in`}
                  disabled={disabled}
                  onClick={() => void cancelAuthFlow()}
                >
                  <T>Cancel</T>
                </Button>
              </>
            ) : !active && !needsExternalSetup && provider.setup?.canAuthenticate !== false ? (
              <Button
                size="sm"
                variant="secondary"
                disabled={disabled || !canStart}
                onClick={openSignInDialog}
              >
                {startActionLabel}
              </Button>
            ) : null}
            {!active && signedIn && (provider.auth.canLogout ?? provider.setup?.canAuthenticate) ? (
              <Button
                size="sm"
                variant="ghost"
                disabled={disabled || !auth}
                onClick={confirmSignOut}
              >
                <T>Sign out</T>
              </Button>
            ) : null}
          </div>
        }
      />

      {dialogSession !== null ? (
        <Dialog
          open
          onOpenChange={(nextOpen) => {
            if (!nextOpen) setDialogSession(null);
          }}
        >
          <WizardPopup size={interaction?.type === "terminal" ? "wide" : "default"}>
            <WizardHeader
              title={
                <span className="flex min-w-0 items-center gap-2.5">
                  <span className="inline-flex size-5 shrink-0 items-center justify-center">
                    <ProviderInstanceIcon
                      driverKind={provider.driver}
                      displayName={providerLabel}
                      iconClassName="size-4"
                    />
                  </span>
                  <span className="truncate">
                    {usesCredentials
                      ? gt`Connect ${{ provider: providerLabel }}`
                      : gt`Sign in to ${{ provider: providerLabel }}`}
                  </span>
                </span>
              }
              description={
                usesCredentials
                  ? gt`Connect on ${{ environment: environmentLabel }} to load models.`
                  : gt`Sign in on ${{ environment: environmentLabel }}.`
              }
            />
            <WizardPanel>{flowBody}</WizardPanel>
            <WizardFooter
              leading={
                active && auth?.flowId ? (
                  <Button
                    size="sm"
                    variant="ghost-muted"
                    aria-label={gt`Cancel sign-in`}
                    disabled={disabled}
                    onClick={() => {
                      void cancelAuthFlow().then((cancelled) => {
                        if (cancelled) setDialogSession(null);
                      });
                    }}
                  >
                    <T>Cancel sign-in</T>
                  </Button>
                ) : null
              }
            >
              {showSignedInConfirmation ? (
                <Button size="sm" onClick={() => setDialogSession(null)}>
                  <T>Done</T>
                </Button>
              ) : active ? (
                <Button size="sm" variant="secondary" onClick={() => setDialogSession(null)}>
                  <T>Close</T>
                </Button>
              ) : (
                <>
                  <Button size="sm" variant="secondary" onClick={() => setDialogSession(null)}>
                    <T>Cancel</T>
                  </Button>
                  {needsExternalSetup && provider.setup?.documentationUrl ? (
                    <Button
                      size="sm"
                      render={
                        <a
                          href={provider.setup.documentationUrl}
                          target="_blank"
                          rel="noreferrer"
                        />
                      }
                    >
                      <T>Open docs</T>
                    </Button>
                  ) : !needsExternalSetup && provider.setup?.canAuthenticate !== false ? (
                    <Button
                      size="sm"
                      disabled={disabled || !canStart}
                      onClick={() => void startAuthFlow()}
                    >
                      {startActionLabel}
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
  return (
    <form
      className="grid gap-2 py-2 text-body leading-normal"
      onSubmit={(event) => {
        event.preventDefault();
        void onSubmit(values).then((sent) => {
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
      <Button type="submit" size="sm" variant="secondary" className="w-fit" disabled={disabled}>
        {submitLabel ?? <T>Connect</T>}
      </Button>
    </form>
  );
}

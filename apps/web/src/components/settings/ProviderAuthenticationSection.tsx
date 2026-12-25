import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { canProviderAuthenticate } from "@t3tools/client-runtime/state/provider-instance-display";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  plaintextStorageQuestion,
  providerSignOutNote,
} from "@t3tools/client-runtime/provider-sign-in";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type {
  ProviderAuthInteraction,
  ProviderAuthRespondInput,
  ProviderAuthResponse,
} from "@t3tools/contracts/providerSetup";
import type { ServerProvider } from "@t3tools/contracts/server";
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { lazy, Suspense, useRef, useState } from "react";
import { CheckIcon, CopyIcon } from "lucide-react";

import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { isWebUrl } from "@t3tools/shared/url";
import { ensureLocalApi } from "../../localApi";
import { useEnvironmentQuery } from "../../state/query";
import { textDirection } from "../../textDirection";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { Alert, AlertDescription } from "../ui/alert";
import { Button } from "../ui/button";
import { Dialog } from "../ui/dialog";
import { Input } from "../ui/input";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import { WizardFooter, WizardHeader, WizardPanel, WizardPopup } from "../ui/wizard";
import { SettingsRow } from "./settingsLayout";
import { RedactedSensitiveText } from "./RedactedSensitiveText";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { readProviderAuthCallbackMode } from "./providerSignInRouting";

const ProviderAuthTerminal = lazy(() => import("./ProviderAuthTerminal"));

interface SignInDialogSession {
  readonly previousFlowId: string | null;
}

interface SignInAttempt {
  readonly flowId: string | null;
  readonly active: boolean;
  readonly signedIn: boolean;
}

type SignInError = { readonly message: string } & (SignInAttempt | { readonly linkId: string });

export function ProviderAuthenticationSection({
  environmentId,
  environmentLabel,
  instanceId,
  provider,
  readOnly,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly instanceId: ProviderInstanceId;
  readonly provider: ServerProvider;
  readonly readOnly: boolean;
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
  const [methodId, setMethodId] = useState("");
  const [draft, setDraft] = useState({ id: "", values: {} as Record<string, string> });
  const [error, setError] = useState<SignInError | null>(null);
  const [pending, setPending] = useState<"cancel" | "signOut" | "other" | null>(null);
  const [session, setSession] = useState<SignInDialogSession | null>(null);
  const pendingRef = useRef(false);
  const terminalQueue = useRef<ProviderAuthRespondInput[]>([]);
  const terminalSending = useRef(false);
  const auth = query.data;
  const interaction = auth?.interaction;
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    target: {
      target: "Provider sign-in link",
      unavailableMessage: msg("Clipboard API is unavailable while copying Provider sign-in link."),
      failureMessage: msg("Failed to copy Provider sign-in link to the clipboard."),
    },
    onCopy: () => {
      if (interaction?.type === "browser" && interaction.requiresConsent)
        void send({ type: "browser", action: "accept" });
    },
    onError: () => setLinkError(gt`Could not copy the sign-in link.`),
  });
  const active =
    auth?.phase === "starting" || auth?.phase === "waiting" || auth?.phase === "verifying";
  // The server only replays the last 16,384 characters of terminal output.
  const keepTerminal = active && interaction?.type === "terminal";
  const signedIn =
    provider.auth.status === "authenticated" ||
    (provider.auth.status === "unknown" && auth?.phase === "succeeded");
  const isDiscovering =
    provider.driver === "acpRegistry" &&
    !active &&
    !signedIn &&
    !query.error &&
    auth?.methods === undefined;
  const canAuthenticate = canProviderAuthenticate(provider, auth);
  const needsExternalSetup =
    !active &&
    !signedIn &&
    (!canAuthenticate || (provider.driver === "acpRegistry" && auth?.methods?.length === 0));
  const usesCredentials =
    provider.driver === "antigravity" &&
    (provider.auth.type === "gemini-api-key" || provider.auth.type === "agent-platform");
  const providerName = provider.displayName?.trim() || provider.driver;
  const accountDescription = active
    ? auth?.phase === "starting"
      ? (auth.message ?? (usesCredentials ? gt`Connecting…` : gt`Starting sign-in…`))
      : ((interaction ? null : auth?.message) ??
        (auth?.phase === "verifying"
          ? usesCredentials
            ? gt`Checking credentials and loading models…`
            : gt`Checking your account…`
          : interaction?.type === "terminal"
            ? gt`Complete sign-in in the terminal.`
            : interaction?.type === "credentials"
              ? gt`Enter your credentials to continue.`
              : interaction?.type === "plaintextStorage"
                ? gt`Choose how to save your sign-in.`
                : gt`Finish signing in in your browser.`))
    : signedIn
      ? gt`Signed in.`
      : isDiscovering
        ? gt`Discovering sign-in methods…`
        : needsExternalSetup
          ? gt`No in-app sign-in advertised. Follow the provider's docs to finish setup.`
          : usesCredentials
            ? gt`Connect on ${{ environment: environmentLabel }} to load models.`
            : gt`Sign in on ${{ environment: environmentLabel }}.`;
  const ending = pending === "cancel" || pending === "signOut";
  const statusMessage = auth?.phase === "failed" ? auth.message : null;
  const disabled = readOnly || pending !== null || query.error !== null || isDiscovering;
  const hasMethodChoice = (auth?.methods?.length ?? 0) > 1;
  const selectedMethodId = auth?.methods?.some((method) => method.id === methodId) ? methodId : "";
  const canStart =
    !active &&
    !needsExternalSetup &&
    canAuthenticate &&
    provider.enabled &&
    provider.installed &&
    Boolean(auth);
  const startLabel = signedIn
    ? gt`Change account`
    : auth?.phase === "failed" || auth?.phase === "cancelled"
      ? usesCredentials
        ? gt`Retry connection`
        : gt`Retry sign-in`
      : usesCredentials
        ? gt`Connect`
        : gt`Sign in`;
  // The previous success can linger, and a fast change can skip every active render.
  const showSignedIn =
    signedIn &&
    session !== null &&
    auth?.phase === "succeeded" &&
    auth.flowId !== null &&
    auth.flowId !== session.previousFlowId;
  const draftId = `${auth?.flowId ?? ""}:${interaction?.id ?? ""}`;
  const values = draft.id === draftId ? draft.values : {};
  const url =
    interaction?.type === "browser" || interaction?.type === "deviceCode"
      ? interaction.url
      : auth?.authorizationUrl;

  const attempt: SignInAttempt = { flowId: auth?.flowId ?? null, active, signedIn };
  // A failed sign-out can clear the flow id, and its error must stay.
  const errorApplies =
    error !== null &&
    ("linkId" in error
      ? auth?.phase === "waiting" && error.linkId === draftId
      : error.active === active &&
        error.signedIn === signedIn &&
        (error.flowId === attempt.flowId || (!active && attempt.flowId === null)));
  const shownError =
    (errorApplies ? error.message : null) ?? query.error ?? (pending ? null : statusMessage);

  function setLinkError(message: string) {
    setError({ linkId: draftId, message });
  }

  function closeDialog() {
    setError(null);
    setSession(null);
  }

  async function run(
    command: () => Promise<AtomCommandResult<unknown, unknown>>,
    action: NonNullable<typeof pending> = "other",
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
          ...attempt,
          message:
            failure instanceof Error
              ? (thrownErrorMessage(failure, m) ?? failure.message)
              : gt`Provider sign-in failed. Try again.`,
        });
      }
    } catch {
      setError({ ...attempt, message: gt`Provider sign-in failed. Try again.` });
    }
    pendingRef.current = false;
    setPending(null);
    return succeeded;
  }

  function startSignIn() {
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

  function cancelSignIn() {
    const flowId = auth?.flowId;
    if (!flowId) return Promise.resolve(false);
    return run(() => cancel({ environmentId, input: { instanceId, flowId } }), "cancel");
  }

  // With one way to sign in the dialog starts it at once, as the row's button did.
  function openDialog() {
    setError(null);
    setSession({ previousFlowId: active ? null : (auth?.flowId ?? null) });
    if (!hasMethodChoice && canStart) void startSignIn();
  }

  const storageQuestion = m(plaintextStorageQuestion(providerName, environmentLabel));

  async function send(response: ProviderAuthResponse) {
    if (!auth?.flowId || !interaction) return false;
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
      setLinkError(gt`This sign-in link is not a web address, so it was not opened.`);
      return;
    }
    const requiresConsent = interaction?.type === "browser" && interaction.requiresConsent;
    // Reserve tabs before awaiting consent; browsers block later opens.
    const pending = requiresConsent && !window.desktopBridge ? window.open("", "_blank") : null;
    if (pending) pending.opener = null;
    try {
      if (requiresConsent && !(await send({ type: "browser", action: "accept" }))) {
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

  function confirmSignOut() {
    const question = gt`Sign out of ${{ provider: providerName }} on ${{ environment: environmentLabel }}? This stops running threads that share this sign-in. Thread history is kept.`;
    const note = providerSignOutNote(provider, environmentLabel);
    void ensureLocalApi()
      .dialogs.confirm(note === null ? question : `${question} ${m(note)}`)
      .then((confirmed) => {
        if (confirmed) void run(() => logout(target), "signOut");
      });
  }

  const email = provider.auth.email?.trim() ? (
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

  const status =
    active || showSignedIn ? (
      <p role="status" className="min-w-0 text-sm text-muted-foreground">
        {showSignedIn ? (email ?? accountDescription) : accountDescription}
      </p>
    ) : null;

  const step = (
    <div className="grid gap-2">
      {!active && !showSignedIn && hasMethodChoice ? (
        <label className="grid gap-1.5 text-sm text-foreground">
          <T>Sign-in method</T>
          <Select
            value={selectedMethodId}
            disabled={disabled}
            onValueChange={(value) => setMethodId(value ?? "")}
          >
            <SelectTrigger aria-label={gt`Sign-in method`} className="w-full">
              <SelectValue>
                {auth?.methods?.find((method) => method.id === selectedMethodId)?.name ??
                  gt`Provider default`}
              </SelectValue>
            </SelectTrigger>
            <SelectPopup>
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
        </label>
      ) : null}
      {url ? (
        <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-3">
          {status}
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              size="sm"
              variant="outline"
              disabled={disabled}
              onClick={() => void openBrowser()}
            >
              <T>Open browser</T>
            </Button>
            <SharedTooltipTrigger
              render={
                <Button
                  aria-label={isCopied ? gt`Copied` : gt`Copy sign-in link`}
                  size="icon-sm"
                  variant="ghost-muted"
                  disabled={disabled}
                  // Copy during the click to retain clipboard activation; consent must still be
                  // recorded before use.
                  onClick={() => copyToClipboard(url, undefined)}
                >
                  {isCopied ? <CheckIcon /> : <CopyIcon />}
                </Button>
              }
              label={isCopied ? gt`Copied` : gt`Copy sign-in link`}
            />
          </div>
        </div>
      ) : (
        status
      )}
      {interaction?.type === "deviceCode" ? (
        <p className="py-2 text-sm text-muted-foreground">
          <T>
            Enter code{" "}
            <code className="select-all font-mono text-foreground">
              <Var>{interaction.userCode}</Var>
            </code>{" "}
            in your browser.
          </T>
        </p>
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
                      if (!isAtomCommandInterrupted(result))
                        setError({
                          ...attempt,
                          flowId: input.flowId,
                          message: gt`The provider sign-in terminal is no longer available.`,
                        });
                      break;
                    }
                  }
                })()
                  .catch(() => {
                    terminalQueue.current = [];
                    setError({
                      ...attempt,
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
            onChoose={(allow) => void send({ type: "plaintextStorage", allow })}
          />
        </div>
      ) : null}
      {url && (interaction?.type === "browser" ? interaction.acceptsCallback : !interaction) ? (
        <form
          className="grid gap-2 py-2 text-sm leading-normal"
          onSubmit={(event) => {
            event.preventDefault();
            if (!auth?.flowId || !values.callback?.trim()) return;
            void run(() =>
              complete({
                environmentId,
                input: { instanceId, flowId: auth.flowId!, callbackUrl: values.callback! },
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
            <T>Continue</T>
          </Button>
        </form>
      ) : null}
    </div>
  );

  return (
    <>
      <SettingsRow
        title={gt`Account`}
        description={
          signedIn && !active && email ? (
            <span>{email}</span>
          ) : (
            <span role="status">{accountDescription}</span>
          )
        }
        status={
          session === null && shownError ? (
            <p role="alert" className="text-destructive [overflow-wrap:anywhere]">
              {shownError}
            </p>
          ) : undefined
        }
        control={
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            {needsExternalSetup && provider.setup?.documentationUrl ? (
              <Button
                size="sm"
                variant="outline"
                render={
                  <a href={provider.setup.documentationUrl} target="_blank" rel="noreferrer" />
                }
              >
                <T>Open docs</T>
              </Button>
            ) : (active ? auth?.flowId : !needsExternalSetup && canAuthenticate) ? (
              <>
                {/* One button that stays focusable during a cancel or sign-out, so a closing dialog can return focus to it. */}
                <Button
                  size="sm"
                  variant="outline"
                  disabled={
                    readOnly || query.error !== null || isDiscovering || !(active || canStart)
                  }
                  aria-disabled={ending || undefined}
                  onClick={() => {
                    if (!ending) openDialog();
                  }}
                >
                  {active ? <T>Continue sign-in</T> : startLabel}
                </Button>
                {active ? (
                  <Button
                    size="sm"
                    variant="ghost-muted"
                    aria-label={gt`Cancel sign-in`}
                    disabled={disabled}
                    onClick={() => void cancelSignIn()}
                  >
                    <T>Cancel</T>
                  </Button>
                ) : null}
              </>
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
      {session !== null || keepTerminal ? (
        <Dialog
          open={session !== null}
          onOpenChange={(open) => {
            if (!open) closeDialog();
          }}
        >
          <WizardPopup keepMounted={keepTerminal} size={keepTerminal ? "wide" : "default"}>
            <WizardHeader
              title={
                <span className="flex min-w-0 items-center gap-2">
                  <ProviderInstanceIcon
                    driverKind={provider.driver}
                    displayName={providerName}
                    iconClassName="size-4"
                  />
                  <span className="truncate">
                    {usesCredentials
                      ? gt`Connect ${{ provider: providerName }}`
                      : gt`Sign in to ${{ provider: providerName }}`}
                  </span>
                </span>
              }
              description={
                usesCredentials
                  ? gt`Connect on ${{ environment: environmentLabel }} to load models.`
                  : gt`Sign in on ${{ environment: environmentLabel }}.`
              }
            />
            <WizardPanel>
              <div className="grid gap-3">
                {step}
                {shownError ? (
                  <Alert variant="error">
                    <AlertDescription className="[overflow-wrap:anywhere]">
                      {shownError}
                    </AlertDescription>
                  </Alert>
                ) : null}
              </div>
            </WizardPanel>
            <WizardFooter
              leading={
                active && auth?.flowId ? (
                  <Button
                    size="sm"
                    variant="ghost-muted"
                    disabled={disabled}
                    onClick={() =>
                      void cancelSignIn().then((cancelled) => {
                        if (cancelled) setSession(null);
                      })
                    }
                  >
                    <T>Cancel sign-in</T>
                  </Button>
                ) : null
              }
            >
              {showSignedIn ? (
                <Button size="sm" onClick={closeDialog}>
                  <T>Done</T>
                </Button>
              ) : active || pending ? (
                <Button size="sm" variant="outline" onClick={closeDialog}>
                  <T>Close</T>
                </Button>
              ) : (
                <>
                  <Button size="sm" variant="outline" onClick={closeDialog}>
                    <T>Cancel</T>
                  </Button>
                  {canStart ? (
                    <Button size="sm" disabled={disabled} onClick={() => void startSignIn()}>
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

/** Whether the provider may save the sign-in in a file without encryption. */
export function ProviderAuthPlaintextChoice({
  size,
  disabled,
  onChoose,
}: {
  readonly size: "xs" | "sm";
  readonly disabled: boolean;
  readonly onChoose: (allow: boolean) => void;
}) {
  return (
    <div className="flex flex-wrap items-center gap-2">
      <Button size={size} variant="outline" disabled={disabled} onClick={() => onChoose(true)}>
        <T>Save without encryption</T>
      </Button>
      <Button size={size} variant="ghost" disabled={disabled} onClick={() => onChoose(false)}>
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
  return (
    <form
      className="grid gap-2 py-2 text-sm leading-normal"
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
      <Button type="submit" size="sm" variant="outline" className="w-fit" disabled={disabled}>
        {submitLabel ?? <T>Connect</T>}
      </Button>
    </form>
  );
}

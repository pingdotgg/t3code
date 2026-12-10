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
import { msg, T, useGT, useMessages, Var } from "gt-react";
import { lazy, Suspense, useRef, useState } from "react";
import { CheckIcon, CopyIcon } from "lucide-react";

import { writeTextToClipboard } from "../../hooks/useCopyToClipboard";
import { isWebUrl } from "../../browser/webUrl";
import { ensureLocalApi } from "../../localApi";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import { SettingsRow } from "./settingsLayout";
import { RedactedSensitiveText } from "./RedactedSensitiveText";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { readProviderAuthCallbackMode } from "./providerSignInRouting";

const ProviderAuthTerminal = lazy(() => import("./ProviderAuthTerminal"));

const INITIAL_OTHER_METHODS_VISIBLE = 4;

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
  const gt = useGT();
  const target = { environmentId, input: { instanceId } };
  const query = useEnvironmentQuery(
    readOnly ? null : serverEnvironment.providerAuthState(target),
    useMessages(),
  );
  const commands = { reportFailure: false, reportDefect: false };
  const start = useAtomCommand(serverEnvironment.startProviderAuth, commands);
  const respond = useAtomCommand(serverEnvironment.respondProviderAuth, commands);
  const complete = useAtomCommand(serverEnvironment.completeProviderAuth, commands);
  const cancel = useAtomCommand(serverEnvironment.cancelProviderAuth, commands);
  const logout = useAtomCommand(serverEnvironment.logoutProviderAuth, commands);
  const [draft, setDraft] = useState({ id: "", values: {} as Record<string, string> });
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [showAllMethods, setShowAllMethods] = useState(false);
  const [copiedCodeFlowId, setCopiedCodeFlowId] = useState<string | null>(null);
  const [lastMethodId, setLastMethodId] = useState<string | undefined>(undefined);
  const pendingRef = useRef(false);
  const terminalQueue = useRef<ProviderAuthRespondInput[]>([]);
  const terminalSending = useRef(false);
  const auth = query.data;
  const interaction = auth?.interaction;
  const active =
    auth?.phase === "starting" || auth?.phase === "waiting" || auth?.phase === "verifying";
  const isFreeOnly = provider.driver === "opencode" && provider.auth.type === "opencode-free";
  const signedIn =
    (!isFreeOnly && provider.auth.status === "authenticated") ||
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
    !isFreeOnly &&
    (provider.setup?.canAuthenticate === false ||
      (provider.driver === "acpRegistry" && auth?.methods?.length === 0));
  const usesCredentials =
    provider.driver === "antigravity" &&
    (provider.auth.type === "gemini-api-key" || provider.auth.type === "agent-platform");
  const url =
    interaction?.type === "browser" || interaction?.type === "deviceCode"
      ? interaction.url
      : auth?.authorizationUrl;
  const providerMessage = auth?.message?.trim() || null;
  const accountDescription = active
    ? auth?.phase === "starting"
      ? (providerMessage ?? (usesCredentials ? gt`Connecting…` : gt`Starting sign-in…`))
      : auth?.phase === "verifying"
        ? (providerMessage ??
          (usesCredentials
            ? gt`Checking credentials and loading models…`
            : gt`Checking your account…`))
        : (providerMessage ??
          (interaction?.type === "terminal"
            ? gt`Complete sign-in in the terminal below.`
            : interaction?.type === "deviceCode"
              ? gt`Enter the code below in your browser.`
              : interaction?.type === "credentials"
                ? url
                  ? gt`Open the sign-in page, then paste your code below.`
                  : gt`Enter your credentials below.`
                : gt`Finish signing in in your browser.`))
    : signedIn
      ? provider.auth.label?.trim()
        ? gt`Signed in (${{ label: provider.auth.label.trim() }}).`
        : gt`Signed in.`
      : isFreeOnly
        ? gt`Free models ready. Sign in with OpenCode Zen & Go or connect another provider.`
        : isDiscovering
          ? gt`Discovering sign-in methods…`
          : needsExternalSetup
            ? gt`No in-app sign-in advertised. Follow the provider's docs to finish setup.`
            : usesCredentials
              ? gt`Connect on ${{ environment: environmentLabel }} to load models.`
              : gt`Sign in on ${{ environment: environmentLabel }}.`;
  const statusMessage = auth?.phase === "failed" ? auth.message : null;
  const disabled = readOnly || pending || query.error !== null || isDiscovering;
  const draftId = `${auth?.flowId ?? ""}:${interaction?.id ?? ""}`;
  const values = draft.id === draftId ? draft.values : {};
  const methods = auth?.methods ?? [];
  const primaryMethod = methods[0] ?? null;
  const otherMethods = methods.slice(1);
  const canStartAuth = !active && !needsExternalSetup && provider.setup?.canAuthenticate !== false;
  const canStartNow =
    canStartAuth && !disabled && provider.enabled && provider.installed && Boolean(auth);
  const visibleOtherMethods = showAllMethods
    ? otherMethods
    : otherMethods.slice(0, INITIAL_OTHER_METHODS_VISIBLE);
  const showOtherMethods =
    canStartAuth && provider.enabled && provider.installed && otherMethods.length > 0;
  const copiedCode = copiedCodeFlowId !== null && copiedCodeFlowId === draftId;

  async function run(command: () => Promise<AtomCommandResult<unknown, unknown>>) {
    if (pendingRef.current) return false;
    pendingRef.current = true;
    setPending(true);
    setError(null);
    const settled = await settlePromise(command);
    pendingRef.current = false;
    setPending(false);
    if (settled._tag === "Failure") {
      setError(gt`Provider sign-in failed. Try again.`);
      return false;
    }
    const result = settled.value;
    if (result._tag === "Success") return true;
    if (!isAtomCommandInterrupted(result)) {
      const failure = squashAtomCommandFailure(result);
      setError(
        failure instanceof Error
          ? (thrownErrorMessage(failure, m) ?? failure.message)
          : gt`Provider sign-in failed. Try again.`,
      );
    }
    return false;
  }

  async function send(response: ProviderAuthResponse) {
    if (!auth?.flowId || !interaction) return false;
    return run(() =>
      respond({
        environmentId,
        input: { instanceId, flowId: auth.flowId!, interactionId: interaction.id, response },
      }),
    );
  }

  function startMethod(selectedMethodId?: string) {
    setLastMethodId(selectedMethodId);
    void run(() =>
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
    if (requiresConsent && !(await send({ type: "browser", action: "accept" }))) {
      pendingWindow?.close();
      return;
    }
    const opened = await settlePromise(async () => {
      if (pendingWindow) pendingWindow.location.href = url;
      else await ensureLocalApi().shell.openExternal(url);
    });
    if (opened._tag === "Failure") {
      pendingWindow?.close();
      setError(gt`Could not open the sign-in page. Copy the link and open it in your browser.`);
      return;
    }
    setError(null);
  }

  function updateDraft(name: string, value: string) {
    setDraft({ id: draftId, values: { ...values, [name]: value } });
  }

  const isRetry = !signedIn && (auth?.phase === "failed" || auth?.phase === "cancelled");
  const primaryActionMethodId =
    isRetry && lastMethodId !== undefined && methods.some((method) => method.id === lastMethodId)
      ? lastMethodId
      : primaryMethod?.id;

  const primaryButtonLabel = signedIn
    ? gt`Change account`
    : isRetry
      ? usesCredentials
        ? gt`Retry connection`
        : gt`Retry sign-in`
      : primaryMethod && methods.length > 1
        ? /^sign in\b/i.test(primaryMethod.name)
          ? primaryMethod.name
          : gt`Sign in with ${{ method: primaryMethod.name }}`
        : usesCredentials
          ? gt`Connect`
          : gt`Sign in`;

  return (
    <SettingsRow
      title={gt`Account`}
      description={
        signedIn && !active && provider.auth.email?.trim() ? (
          <span>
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
          </span>
        ) : (
          <span role="status">{accountDescription}</span>
        )
      }
      status={
        statusMessage ? (
          <p role="status" className="[overflow-wrap:anywhere]">
            {statusMessage}
          </p>
        ) : undefined
      }
      control={
        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
          {url ? (
            <>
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
                    aria-label={gt`Copy sign-in link`}
                    size="icon-sm"
                    variant="ghost-muted"
                    disabled={disabled}
                    onClick={() => {
                      // Copy during the click to retain clipboard activation; consent must still be
                      // recorded before use.
                      const copied = writeTextToClipboard(url, {
                        target: "Provider sign-in link",
                        unavailableMessage: msg(
                          "Clipboard API is unavailable while copying Provider sign-in link.",
                        ),
                        failureMessage: msg(
                          "Failed to copy Provider sign-in link to the clipboard.",
                        ),
                      });
                      void (async () => {
                        await copied;
                        if (interaction?.type === "browser" && interaction.requiresConsent)
                          await send({ type: "browser", action: "accept" });
                      })().catch(() => setError(gt`Could not copy the sign-in link.`));
                    }}
                  >
                    <CopyIcon />
                  </Button>
                }
                label={
                  <>
                    <T>Copy sign-in link</T>
                  </>
                }
              />
            </>
          ) : null}
          <>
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
            ) : active && auth?.flowId ? (
              <Button
                size="sm"
                variant="ghost-muted"
                aria-label={gt`Cancel sign-in`}
                disabled={disabled}
                onClick={() =>
                  void run(() =>
                    cancel({ environmentId, input: { instanceId, flowId: auth.flowId! } }),
                  )
                }
              >
                <T>Cancel</T>
              </Button>
            ) : canStartAuth ? (
              <Button
                size="sm"
                variant="outline"
                disabled={!canStartNow}
                onClick={() => startMethod(primaryActionMethodId)}
              >
                {primaryButtonLabel}
              </Button>
            ) : null}
            {!active && signedIn && (provider.auth.canLogout ?? provider.setup?.canAuthenticate) ? (
              <Button
                size="sm"
                variant="ghost"
                disabled={disabled || !auth}
                onClick={() => {
                  void ensureLocalApi()
                    .dialogs.confirm(
                      gt`Sign out of ${{ provider: provider.displayName ?? provider.driver }} on ${{ environment: environmentLabel }}? This stops running threads that share this sign-in. Thread history is kept.`,
                    )
                    .then((confirmed) => {
                      if (confirmed) void run(() => logout(target));
                    });
                }}
              >
                <T>Sign out</T>
              </Button>
            ) : null}
          </>
        </div>
      }
    >
      {interaction?.type === "terminal" ||
      interaction?.type === "credentials" ||
      interaction?.type === "deviceCode" ||
      (url && (interaction?.type === "browser" ? interaction.acceptsCallback : !interaction)) ||
      showOtherMethods ||
      error ||
      query.error ? (
        <>
          {interaction?.type === "deviceCode" ? (
            <div className="flex flex-wrap items-center gap-2 py-2 text-sm text-muted-foreground">
              <span>
                <T>
                  Enter code{" "}
                  <code className="select-all font-mono text-foreground">
                    <Var>{interaction.userCode}</Var>
                  </code>{" "}
                  in your browser.
                </T>
              </span>
              <Button
                size="xs"
                variant="outline"
                disabled={disabled}
                onClick={() => {
                  void writeTextToClipboard(interaction.userCode, {
                    target: "Device sign-in code",
                    unavailableMessage: msg(
                      "Clipboard API is unavailable while copying Device sign-in code.",
                    ),
                    failureMessage: msg("Failed to copy Device sign-in code to the clipboard."),
                  }).then(
                    () => setCopiedCodeFlowId(draftId),
                    () => setError(gt`Could not copy the sign-in code.`),
                  );
                }}
              >
                {copiedCode ? <CheckIcon /> : <CopyIcon />}
                {copiedCode ? gt`Copied` : gt`Copy code`}
              </Button>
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
                          terminalQueue.current = [];
                          if (!isAtomCommandInterrupted(result))
                            setError(gt`The provider sign-in terminal is no longer available.`);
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
          ) : null}
          {interaction?.type === "credentials" ? (
            <ProviderAuthCredentialsForm
              key={draftId}
              fields={interaction.fields}
              disabled={disabled}
              onSubmit={(credentials) => send({ type: "credentials", values: credentials })}
            />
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
              <div>
                <Button
                  type="submit"
                  size="sm"
                  variant="outline"
                  disabled={disabled || !values.callback?.trim()}
                >
                  <T>Continue</T>
                </Button>
              </div>
            </form>
          ) : null}
          {showOtherMethods ? (
            <div className="my-2 rounded-md border border-border/60 bg-muted/20 p-2.5">
              <p className="text-2xs font-medium tracking-wide text-muted-foreground uppercase">
                <T>Other sign-in methods</T>
              </p>
              <div className="mt-2 divide-y divide-border/40">
                {visibleOtherMethods.map((method) => (
                  <div
                    key={method.id}
                    className="flex items-center justify-between gap-3 py-1.5 first:pt-0 last:pb-0"
                  >
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-xs font-medium text-foreground">{method.name}</p>
                      {method.description ? (
                        <p className="truncate text-2xs text-muted-foreground">
                          {method.description}
                        </p>
                      ) : null}
                    </div>
                    <Button
                      size="xs"
                      variant="outline"
                      disabled={!canStartNow}
                      onClick={() => startMethod(method.id)}
                    >
                      {method.type === "credentials" ? gt`Connect` : gt`Sign in`}
                    </Button>
                  </div>
                ))}
              </div>
              {otherMethods.length > INITIAL_OTHER_METHODS_VISIBLE ? (
                <div className="mt-2 border-t border-border/40 pt-1.5">
                  <Button
                    size="xs"
                    variant="ghost-muted"
                    onClick={() => setShowAllMethods((open) => !open)}
                  >
                    {showAllMethods
                      ? gt`Show fewer`
                      : gt`Show all ${{ count: otherMethods.length }} other methods`}
                  </Button>
                </div>
              ) : null}
            </div>
          ) : null}
          {error || query.error ? (
            <p role="alert" className="py-2 text-xs text-destructive">
              {error ?? query.error}
            </p>
          ) : null}
        </>
      ) : null}
    </SettingsRow>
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
      <div>
        <Button type="submit" size="sm" variant="outline" disabled={disabled}>
          {submitLabel ?? <T>Connect</T>}
        </Button>
      </div>
    </form>
  );
}

import type {
  EnvironmentId,
  ProviderAuthState,
  ProviderInstanceId,
  ServerProvider,
  ServerSettings,
} from "@t3tools/contracts";
import { resolveProviderInstanceDisplayName as agentName } from "@t3tools/client-runtime/state/provider-instance-display";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { vendorCliInstallCommand } from "@t3tools/shared/vendorCliInstall";
import { Atom } from "effect/reactivity";
import { msg, T, useGT, useMessages } from "gt-react";
import { CheckIcon, ChevronDownIcon, CopyIcon } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { m } from "~/i18n/messages";
import { isWebUrl } from "../../browser/webUrl";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { ensureLocalApi } from "../../localApi";
import { cn } from "../../lib/utils";
import {
  createWelcomeSetupQueue,
  installOutcome,
  isAuthRunning,
  signInHost,
  signInPageToOpen,
  welcomeSetupRow,
  welcomeSetupStep,
  type WelcomeSetupRow,
  type WelcomeSetupStep,
} from "../../onboarding/welcomeSetup.logic";
import { isFirstClassAgentDriver } from "../../onboarding/welcomePage.logic";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { waitForQuerySettled } from "../../state/waitForQuerySettled";
import { CommandBlock } from "../CommandBlock";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import { ProviderAuthCredentialsForm } from "../settings/ProviderAuthenticationSection";
import { readProviderAuthCallbackMode } from "../settings/providerSignInRouting";
import { Button } from "../ui/button";
import { Collapsible, CollapsiblePanel, CollapsibleTrigger } from "../ui/collapsible";
import { Input } from "../ui/input";
import { toastManager } from "../ui/toast";
import { ToggleGroup, ToggleGroupItem } from "../ui/toggle-group";

type ComputerSettings = Pick<ServerSettings, "providerInstances" | "projectSettingsOverrides">;

const QUIET = { reportFailure: false, reportDefect: false } as const;
// Stands in for a flow that a method switch is replacing, so its cancel does not end the wait.
const SWITCHING = "switching";
// How long Set up waits for the agent's status to show a finished step before it stops.
const STEP_SETTLE_TIMEOUT_MS = 45_000;

// Rows share one icon column, so names, checkboxes, and steps line up down the page.
export function RowIcon({ children }: { readonly children: ReactNode }) {
  return (
    <span className="flex size-5 shrink-0 items-center justify-center text-muted-foreground">
      {children}
    </span>
  );
}

/** One agent on the Welcome page: icon, name, a detail line, and what sits at the end. */
export function AgentRowLayout({
  provider,
  detail,
  trailing,
  compact = false,
}: {
  readonly provider: ServerProvider;
  readonly detail: ReactNode;
  readonly trailing: ReactNode;
  readonly compact?: boolean;
}) {
  const name = agentName(provider);
  return (
    <div className={cn("flex items-center gap-3", compact ? "min-h-9" : "min-h-10 py-1")}>
      <RowIcon>
        <ProviderInstanceIcon
          driverKind={provider.driver}
          displayName={name}
          iconClassName={compact ? "size-4" : "size-[18px]"}
        />
      </RowIcon>
      <div className="min-w-0 flex-1">
        <span className={cn("block truncate text-sm text-foreground", !compact && "font-medium")}>
          {name}
        </span>
        {detail ? (
          <p className="line-clamp-2 text-xs leading-relaxed break-words text-muted-foreground">
            {detail}
          </p>
        ) : null}
      </div>
      <div className="shrink-0">{trailing}</div>
    </div>
  );
}

export function ReadyMark() {
  return (
    <span className="inline-flex items-center gap-1.5 text-xs font-medium text-success-foreground">
      <CheckIcon className="size-3.5" />
      <T context="agent status">Ready</T>
    </span>
  );
}

/**
 * Runs Set up for the Welcome page's agents: turn on, install, then sign in, each in the app
 * when the agent says it can and in a terminal when it cannot. Reads the latest status from the
 * registry at each step, because a step can start minutes after the click that asked for it.
 */
export function useWelcomeSetup({
  environmentId,
  setupModeLocked,
  turnOn,
  openTerminal,
}: {
  readonly environmentId: EnvironmentId;
  readonly setupModeLocked: (provider: ServerProvider) => boolean;
  readonly turnOn: (provider: ServerProvider) => Promise<boolean>;
  // Resolves once the terminal closes.
  readonly openTerminal: (provider: ServerProvider) => Promise<void>;
}) {
  const gt = useGT();
  const startInstall = useAtomCommand(serverEnvironment.startProviderInstall, QUIET);
  const startAuth = useAtomCommand(serverEnvironment.startProviderAuth, QUIET);
  const cancelAuth = useAtomCommand(serverEnvironment.cancelProviderAuth, QUIET);
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, QUIET);
  const [queue] = useState(createWelcomeSetupQueue);
  const [busy, setBusy] = useState<ReadonlySet<ProviderInstanceId>>(() => new Set());
  const busyRef = useRef(new Set<ProviderInstanceId>());
  // The flow each agent's sign-in waits on, and the method the user picked for it.
  const flowsRef = useRef(new Map<ProviderInstanceId, string | null>());
  const methodsRef = useRef(new Map<ProviderInstanceId, string>());
  // Ends an agent's wait when a method switch fails to start the new sign-in.
  const releaseRef = useRef(new Map<ProviderInstanceId, () => void>());
  const signalRef = useRef<AbortSignal | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- ends the waits on server state when the page unmounts
  useEffect(() => {
    const controller = new AbortController();
    signalRef.current = controller.signal;
    return () => controller.abort();
  }, []);

  const authAtom = (instanceId: ProviderInstanceId) =>
    serverEnvironment.providerAuthState({ environmentId, input: { instanceId } });

  const read = (instanceId: ProviderInstanceId) => {
    const provider = appAtomRegistry
      .get(serverEnvironment.providersValueAtom(environmentId))
      ?.find((candidate) => candidate.instanceId === instanceId);
    if (provider === undefined) return null;
    const settings = appAtomRegistry.get(
      serverEnvironment.configValueAtom(environmentId),
    )?.settings;
    return { provider, step: welcomeSetupStep(provider, settings, setupModeLocked(provider)) };
  };

  // Resolves with the agent's status once `done` holds, or null when the page closes.
  const waitFor = (
    instanceId: ProviderInstanceId,
    done: (snapshot: NonNullable<ReturnType<typeof read>>) => boolean,
    signal: AbortSignal,
  ) =>
    new Promise<ReturnType<typeof read>>((resolve) => {
      let finished = false;
      const unsubscribes: Array<() => void> = [];
      const finish = (snapshot: ReturnType<typeof read>) => {
        if (finished) return;
        finished = true;
        for (const unsubscribe of unsubscribes) unsubscribe();
        signal.removeEventListener("abort", onAbort);
        resolve(snapshot);
      };
      const onAbort = () => finish(null);
      const check = () => {
        const snapshot = read(instanceId);
        if (snapshot !== null && done(snapshot)) finish(snapshot);
      };
      if (signal.aborted) return finish(null);
      signal.addEventListener("abort", onAbort);
      const atoms: ReadonlyArray<Atom.Atom<unknown>> = [
        serverEnvironment.providersValueAtom(environmentId),
        serverEnvironment.configValueAtom(environmentId),
      ];
      for (const atom of atoms) unsubscribes.push(appAtomRegistry.subscribe(atom, check));
      check();
    });

  const reportFailure = (title: string, result: AtomCommandResult<unknown, unknown>) => {
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
    const cause = squashAtomCommandFailure(result);
    toastManager.add({
      type: "error",
      title,
      ...(cause instanceof Error
        ? { description: thrownErrorMessage(cause, m) ?? cause.message }
        : {}),
    });
  };

  const install = async (provider: ServerProvider, signal: AbortSignal) => {
    const instanceId = provider.instanceId;
    const result = await startInstall({ environmentId, input: { instanceId } });
    if (result._tag !== "Success") {
      reportFailure(gt`Could not install ${{ agent: agentName(provider) }}`, result);
      return false;
    }
    const outcome = await waitForQuerySettled({
      registry: appAtomRegistry,
      atom: serverEnvironment.providerInstallState({ environmentId, input: { instanceId } }),
      settle: (current) => installOutcome(result.value, current),
      signal,
    });
    return outcome === true;
  };

  // Turns the agent on and installs it. True when it needs a sign-in next.
  const prepare = async (instanceId: ProviderInstanceId, signal: AbortSignal) => {
    let snapshot = await waitFor(instanceId, ({ step }) => step !== "wait", signal);
    // Each pass takes one step; a step the status does not move past in time ends the run.
    for (let pass = 0; snapshot !== null && pass < 4; pass += 1) {
      const { provider, step } = snapshot;
      switch (step) {
        case "turnOn":
          if (!(await turnOn(provider))) return false;
          break;
        case "install":
          if (!(await install(provider, signal))) return false;
          void refreshProviders({ environmentId, input: { instanceId } });
          break;
        case "terminalInstall":
          void openTerminal(provider);
          return false;
        case "signIn":
        case "terminalSignIn":
          return true;
        default:
          return false;
      }
      // The first status after a step can still be the old one, so wait for the step to change.
      snapshot = await waitFor(
        instanceId,
        (next) => next.step !== "wait" && next.step !== step,
        AbortSignal.any([signal, AbortSignal.timeout(STEP_SETTLE_TIMEOUT_MS)]),
      );
    }
    return false;
  };

  // Starts a sign-in and opens the vendor's page once the flow has one.
  const startSignIn = async (provider: ServerProvider, signal: AbortSignal) => {
    const instanceId = provider.instanceId;
    const methodId = methodsRef.current.get(instanceId);
    const result = await startAuth({
      environmentId,
      input: {
        instanceId,
        callbackMode: readProviderAuthCallbackMode(environmentId),
        ...(methodId ? { methodId } : {}),
      },
    });
    if (result._tag !== "Success") {
      flowsRef.current.delete(instanceId);
      reportFailure(gt`Could not start sign-in to ${{ agent: agentName(provider) }}`, result);
      return null;
    }
    const flowId = result.value.flowId;
    flowsRef.current.set(instanceId, flowId);
    const page = signInPageToOpen(result.value, flowId);
    void (
      page !== undefined
        ? Promise.resolve(page)
        : waitForQuerySettled({
            registry: appAtomRegistry,
            atom: authAtom(instanceId),
            settle: (state) => signInPageToOpen(state, flowId),
            signal,
          })
    ).then((url) => {
      if (url && !signal.aborted) void openSignInPage(url).catch(() => undefined);
    });
    return flowId;
  };

  // Signs in, then resolves once that sign-in ends, so the next agent's sign-in can start.
  const signIn = async (instanceId: ProviderInstanceId, signal: AbortSignal) => {
    const snapshot = read(instanceId);
    if (snapshot?.step === "terminalSignIn") {
      await openTerminal(snapshot.provider);
      return;
    }
    if (snapshot?.step !== "signIn") return;
    if ((await startSignIn(snapshot.provider, signal)) === null) return;
    const released = new Promise<void>((resolve) => releaseRef.current.set(instanceId, resolve));
    await Promise.race([
      released,
      waitForQuerySettled({
        registry: appAtomRegistry,
        atom: authAtom(instanceId),
        settle: (state) =>
          state !== null &&
          state.flowId === flowsRef.current.get(instanceId) &&
          !isAuthRunning(state)
            ? true
            : undefined,
        signal,
      }),
    ]);
    releaseRef.current.delete(instanceId);
    void refreshProviders({ environmentId, input: { instanceId } });
  };

  /** Sets up each agent not already setting up, in the order given. */
  const run = (instanceIds: ReadonlyArray<ProviderInstanceId>) => {
    const signal = signalRef.current;
    const ids = instanceIds.filter((id) => !busyRef.current.has(id));
    if (signal === null || ids.length === 0) return;
    for (const id of ids) busyRef.current.add(id);
    setBusy(new Set(busyRef.current));
    const runs = queue.run(ids, {
      prepare: (id) => prepare(id, signal),
      signIn: (id) => signIn(id, signal),
    });
    runs.forEach((done, index) => {
      void done.finally(() => {
        busyRef.current.delete(ids[index]!);
        if (!signal.aborted) setBusy(new Set(busyRef.current));
      });
    });
  };

  /** Restarts a sign-in with another method, such as an API key instead of the browser. */
  const switchMethod = async (provider: ServerProvider, methodId: string) => {
    const signal = signalRef.current;
    if (signal === null) return;
    const instanceId = provider.instanceId;
    methodsRef.current.set(instanceId, methodId);
    const current = appAtomRegistry.get(authAtom(instanceId));
    const state = current._tag === "Success" ? current.value : null;
    flowsRef.current.set(instanceId, SWITCHING);
    if (state !== null && isAuthRunning(state) && state.flowId) {
      await cancelAuth({ environmentId, input: { instanceId, flowId: state.flowId } });
    }
    if ((await startSignIn(provider, signal)) === null) releaseRef.current.get(instanceId)?.();
  };

  return { busy, run, switchMethod };
}

/** Opens a sign-in page in the user's browser, on this device. */
async function openSignInPage(url: string) {
  if (!isWebUrl(url)) throw new Error("Not a web address.");
  await ensureLocalApi().shell.openExternal(url);
}

/**
 * A first-class agent's row on the Welcome page, with its sign-in under it while one runs.
 * `step` is what Set up would do next; `queued` says Set up already runs for it.
 */
export function SetupAgentRow({
  environmentId,
  provider,
  settings,
  step,
  queued,
  canSetUp,
  terminalAvailable,
  onSetUp,
  onSwitchMethod,
  onOpenTerminal,
  settingsLink,
}: {
  readonly environmentId: EnvironmentId;
  readonly provider: ServerProvider;
  readonly settings: ComputerSettings | null | undefined;
  readonly step: WelcomeSetupStep;
  readonly queued: boolean;
  readonly canSetUp: boolean;
  // Whether this agent has a terminal command to fall back on.
  readonly terminalAvailable: boolean;
  readonly onSetUp: () => void;
  readonly onSwitchMethod: (methodId: string) => void;
  readonly onOpenTerminal: () => void;
  readonly settingsLink: (label: string) => ReactNode;
}) {
  const gt = useGT();
  const messages = useMessages();
  const instanceId = provider.instanceId;
  const target = { environmentId, input: { instanceId } };
  const installQuery = useEnvironmentQuery(
    provider.setup?.canInstall ? serverEnvironment.providerInstallState(target) : null,
    messages,
  );
  const authQuery = useEnvironmentQuery(
    provider.setup?.canAuthenticate ? serverEnvironment.providerAuthState(target) : null,
    messages,
  );
  const cancelInstall = useAtomCommand(serverEnvironment.cancelProviderInstall, QUIET);
  const install = installQuery.data;
  const auth = authQuery.data;
  const row = welcomeSetupRow({ provider, settings, install, auth });
  const name = agentName(provider);
  const host = signInHost(
    auth?.interaction?.type === "browser" || auth?.interaction?.type === "deviceCode"
      ? auth.interaction.url
      : auth?.authorizationUrl,
  );
  const showPanel =
    auth !== null &&
    (row.kind === "waitingForSignIn" || (row.kind === "failed" && row.step === "signIn"));
  const setUpButton = (label: string) => (
    <Button
      size="xs"
      variant="outline"
      aria-label={gt`${{ action: label }}: ${{ agent: name }}`}
      disabled={!canSetUp || queued}
      onClick={onSetUp}
    >
      {label}
    </Button>
  );
  const trailing =
    row.kind === "ready" ? (
      <ReadyMark />
    ) : row.kind === "checking" ? (
      <span className="text-xs text-muted-foreground">
        <T>Checking…</T>
      </span>
    ) : row.kind === "installing" ? (
      install?.operationId ? (
        <Button
          size="xs"
          variant="ghost-muted"
          aria-label={gt`Cancel install: ${{ agent: name }}`}
          disabled={!canSetUp}
          onClick={() =>
            void cancelInstall({
              environmentId,
              input: { instanceId, operationId: install.operationId! },
            })
          }
        >
          <T>Cancel</T>
        </Button>
      ) : null
    ) : row.kind === "waitingForSignIn" ? null : row.kind === "broken" ? (
      settingsLink(gt({ context: "verb, updates an agent CLI" })`Update`)
    ) : row.kind === "failed" ? (
      // A failed sign-in shows its reason and Retry in the panel under the row.
      showPanel ? null : (
        setUpButton(gt`Retry`)
      )
    ) : step === "done" ? (
      settingsLink(gt`Details`)
    ) : (
      setUpButton(gt`Set up`)
    );
  return (
    <div>
      <AgentRowLayout
        provider={provider}
        detail={<SetupRowDetail row={row} host={host} queued={queued} />}
        trailing={trailing}
      />
      {showPanel ? (
        <SignInPanel
          environmentId={environmentId}
          provider={provider}
          auth={auth}
          host={host}
          canSetUp={canSetUp}
          terminalAvailable={terminalAvailable}
          onRetry={onSetUp}
          onSwitchMethod={onSwitchMethod}
          onOpenTerminal={onOpenTerminal}
        />
      ) : null}
    </div>
  );
}

const megabytes = (bytes: number) => Math.round(bytes / 1_000_000);

function SetupRowDetail({
  row,
  host,
  queued,
}: {
  readonly row: WelcomeSetupRow;
  readonly host: string | null;
  readonly queued: boolean;
}) {
  const gt = useGT();
  switch (row.kind) {
    case "checking":
      return null;
    case "off":
      return gt`Turned off`;
    case "notInstalled":
      return gt`Not installed`;
    case "installing":
      return row.totalBytes === null
        ? gt`Installing`
        : gt`Installing · ${{ downloaded: megabytes(row.downloadedBytes) }} of ${{ total: megabytes(row.totalBytes) }} MB`;
    case "signIn":
      return queued ? gt`Installed. Sign-in is next.` : gt`Not signed in`;
    case "waitingForSignIn":
      return host === null ? gt`Waiting for sign-in` : gt`Waiting for sign-in at ${{ host }}`;
    case "ready":
      return row.label;
    case "broken":
    case "attention":
      return row.message;
    case "failed":
      // The panel under the row gives a failed sign-in's reason, so the row only names it.
      return row.step === "signIn"
        ? gt`Could not sign in.`
        : (row.message ?? gt`Could not install.`);
  }
}

function SignInPanel({
  environmentId,
  provider,
  auth,
  host,
  canSetUp,
  terminalAvailable,
  onRetry,
  onSwitchMethod,
  onOpenTerminal,
}: {
  readonly environmentId: EnvironmentId;
  readonly provider: ServerProvider;
  readonly auth: ProviderAuthState;
  readonly host: string | null;
  readonly canSetUp: boolean;
  readonly terminalAvailable: boolean;
  readonly onRetry: () => void;
  readonly onSwitchMethod: (methodId: string) => void;
  readonly onOpenTerminal: () => void;
}) {
  const gt = useGT();
  const instanceId = provider.instanceId;
  const respond = useAtomCommand(serverEnvironment.respondProviderAuth, QUIET);
  const complete = useAtomCommand(serverEnvironment.completeProviderAuth, QUIET);
  const cancel = useAtomCommand(serverEnvironment.cancelProviderAuth, QUIET);
  const [error, setError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [methodId, setMethodId] = useState<string | null>(null);
  const running = isAuthRunning(auth);
  const interaction = running ? auth.interaction : null;
  const flowId = auth.flowId;
  const methods = auth.methods ?? [];
  const disabled = !canSetUp || pending;

  const send = async (command: () => Promise<AtomCommandResult<unknown, unknown>>) => {
    setPending(true);
    setError(null);
    const result = await command();
    setPending(false);
    if (result._tag === "Success") return true;
    if (!isAtomCommandInterrupted(result)) {
      const cause = squashAtomCommandFailure(result);
      setError(
        cause instanceof Error
          ? (thrownErrorMessage(cause, m) ?? cause.message)
          : gt`Could not sign in. Try again.`,
      );
    }
    return false;
  };

  const openPage = async (url: string) => {
    if (interaction?.type === "browser" && interaction.requiresConsent && flowId) {
      const accepted = await send(() =>
        respond({
          environmentId,
          input: {
            instanceId,
            flowId,
            interactionId: interaction.id,
            response: { type: "browser", action: "accept" },
          },
        }),
      );
      if (!accepted) return;
    }
    await openSignInPage(url).catch(() =>
      setError(gt`Could not open the sign-in page. Copy the link and open it in your browser.`),
    );
  };

  const browserUrl =
    interaction?.type === "browser" ? interaction.url : running ? auth.authorizationUrl : null;

  return (
    <div className="mb-2 ml-8 grid gap-3 border-l border-border/60 py-2 pl-4 text-sm">
      {!running ? (
        <div role="alert" className="flex flex-wrap items-center gap-3">
          <p className="min-w-0 flex-1 text-destructive">
            {auth.message ?? gt`Could not sign in.`}
          </p>
          <Button size="xs" variant="outline" disabled={disabled} onClick={onRetry}>
            <T>Retry</T>
          </Button>
        </div>
      ) : interaction?.type === "deviceCode" ? (
        <DeviceCodeStep
          code={interaction.userCode}
          host={host}
          showCodexHint={provider.driver === "codex"}
          disabled={disabled}
          onOpen={() => void openPage(interaction.url)}
        />
      ) : interaction?.type === "credentials" ? (
        <ProviderAuthCredentialsForm
          key={`${flowId}:${interaction.id}`}
          fields={interaction.fields}
          disabled={disabled}
          onSubmit={(values) =>
            flowId
              ? send(() =>
                  respond({
                    environmentId,
                    input: {
                      instanceId,
                      flowId,
                      interactionId: interaction.id,
                      response: { type: "credentials", values },
                    },
                  }),
                )
              : Promise.resolve(false)
          }
        />
      ) : browserUrl ? (
        <p className="text-muted-foreground">
          {host === null
            ? gt`Finish signing in in your browser. This page updates when you are done.`
            : gt`Finish signing in at ${{ host }} in your browser. This page updates when you are done.`}
        </p>
      ) : (
        <p className="text-muted-foreground">
          <T>Starting sign-in…</T>
        </p>
      )}
      {running ? (
        <div className="flex flex-wrap items-center gap-2">
          {browserUrl && interaction?.type !== "deviceCode" ? (
            <Button
              size="xs"
              variant="outline"
              disabled={disabled}
              onClick={() => void openPage(browserUrl)}
            >
              <T>Open again</T>
            </Button>
          ) : null}
          {flowId ? (
            <Button
              size="xs"
              variant="ghost-muted"
              aria-label={gt`Cancel sign-in`}
              disabled={disabled}
              onClick={() =>
                void send(() => cancel({ environmentId, input: { instanceId, flowId } }))
              }
            >
              <T>Cancel</T>
            </Button>
          ) : null}
        </div>
      ) : null}
      {running && interaction?.type === "browser" && interaction.acceptsCallback && flowId ? (
        <PastedCodeForm
          key={flowId}
          host={host}
          disabled={disabled}
          onSubmit={(code) =>
            send(() =>
              complete({ environmentId, input: { instanceId, flowId, callbackUrl: code } }),
            )
          }
        />
      ) : null}
      {methods.length > 1 ? (
        <ToggleGroup
          aria-label={gt`Sign-in method`}
          value={[methodId ?? methods[0]!.id]}
          onValueChange={(next) => {
            const picked = next[0];
            if (!picked || picked === (methodId ?? methods[0]!.id)) return;
            setMethodId(picked);
            onSwitchMethod(picked);
          }}
          disabled={disabled}
        >
          {methods.map((method) => (
            <ToggleGroupItem key={method.id} value={method.id}>
              {method.name}
            </ToggleGroupItem>
          ))}
        </ToggleGroup>
      ) : null}
      {terminalAvailable ? (
        <Button
          size="xs"
          variant="ghost-muted"
          className="w-fit"
          disabled={disabled}
          onClick={() => {
            if (running && flowId) void cancel({ environmentId, input: { instanceId, flowId } });
            onOpenTerminal();
          }}
        >
          <T>Do it in a terminal instead</T>
        </Button>
      ) : null}
      {error ? (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      ) : null}
    </div>
  );
}

function DeviceCodeStep({
  code,
  host,
  showCodexHint,
  disabled,
  onOpen,
}: {
  readonly code: string;
  readonly host: string | null;
  readonly showCodexHint: boolean;
  readonly disabled: boolean;
  readonly onOpen: () => void;
}) {
  const gt = useGT();
  const { copyToClipboard, isCopied } = useCopyToClipboard({
    timeout: 1500,
    target: {
      target: "sign-in code",
      unavailableMessage: msg("Clipboard API is unavailable while copying the sign-in code."),
      failureMessage: msg("Failed to copy the sign-in code to the clipboard."),
    },
  });
  return (
    <div className="grid gap-2">
      <p className="text-muted-foreground">
        {host === null ? gt`Enter this code in your browser.` : gt`Enter this code at ${{ host }}.`}
      </p>
      <code className="font-mono text-2xl tracking-widest text-foreground select-all">{code}</code>
      <div className="flex flex-wrap items-center gap-2">
        <Button size="xs" variant="outline" disabled={disabled} onClick={onOpen}>
          {host === null ? gt`Open sign-in page` : gt`Open ${{ host }}`}
        </Button>
        <Button size="xs" variant="ghost-muted" onClick={() => copyToClipboard(code, undefined)}>
          {isCopied ? <CheckIcon /> : <CopyIcon />}
          <T>Copy code</T>
        </Button>
      </div>
      {showCodexHint ? (
        <p className="text-xs text-muted-foreground">
          <T>First time? Turn on device code sign-in in ChatGPT security settings.</T>
        </p>
      ) : null}
    </div>
  );
}

function PastedCodeForm({
  host,
  disabled,
  onSubmit,
}: {
  readonly host: string | null;
  readonly disabled: boolean;
  readonly onSubmit: (code: string) => Promise<boolean>;
}) {
  const gt = useGT();
  const [code, setCode] = useState("");
  return (
    <form
      className="grid gap-1.5"
      onSubmit={(event) => {
        event.preventDefault();
        const value = code.trim();
        if (!value) return;
        void onSubmit(value).then((sent) => {
          if (sent) setCode("");
        });
      }}
    >
      <label className="grid gap-1.5 text-xs text-muted-foreground">
        {host === null
          ? gt`If the page shows a code, paste it here.`
          : gt`If ${{ host }} shows a code, paste it here.`}
        <div className="flex gap-2">
          <Input
            size="sm"
            type="password"
            autoComplete="off"
            value={code}
            disabled={disabled}
            maxLength={16_384}
            onChange={(event) => setCode(event.target.value)}
          />
          <Button type="submit" size="sm" variant="outline" disabled={disabled || !code.trim()}>
            <T>Continue</T>
          </Button>
        </div>
      </label>
    </form>
  );
}

/**
 * The vendors' install commands for the agents Set up would install, behind a disclosure, so
 * the user can see what runs before anything does.
 */
export function SetupCommands({
  providers,
  platform,
}: {
  readonly providers: ReadonlyArray<ServerProvider>;
  readonly platform: "darwin" | "linux" | "windows" | "unknown";
}) {
  const gt = useGT();
  const [open, setOpen] = useState(false);
  const commands = providers.flatMap((provider) =>
    isFirstClassAgentDriver(provider.driver)
      ? [{ provider, command: vendorCliInstallCommand(provider.driver, platform) }]
      : [],
  );
  if (commands.length === 0) return null;
  return (
    <div className="pb-1 pl-8">
      <Collapsible open={open} onOpenChange={setOpen}>
        <div className="flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
          <span>
            <T>Set up installs each official CLI with its vendor's installer.</T>
          </span>
          <CollapsibleTrigger render={<Button variant="ghost-muted" size="xs" />}>
            {open ? gt`Hide commands` : gt`Show commands`}
            <ChevronDownIcon className={cn("size-3.5", open && "rotate-180")} />
          </CollapsibleTrigger>
        </div>
        <CollapsiblePanel>
          <div className="grid gap-2 pt-2">
            {commands.map(({ provider, command }) => (
              <div key={provider.instanceId} className="grid gap-1">
                <span className="text-xs text-muted-foreground">{agentName(provider)}</span>
                <CommandBlock command={command} />
              </div>
            ))}
          </div>
        </CollapsiblePanel>
      </Collapsible>
    </div>
  );
}

/** Whether Set up would install this agent, which the command list shows. */
export const willInstall = (step: WelcomeSetupStep) =>
  step === "install" || step === "terminalInstall";

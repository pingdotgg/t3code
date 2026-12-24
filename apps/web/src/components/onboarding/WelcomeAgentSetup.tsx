import { textDirection } from "~/textDirection";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ProviderAuthState, ProviderInstallState } from "@t3tools/contracts/providerSetup";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { ServerSettings } from "@t3tools/contracts/settings";
import { resolveProviderInstanceDisplayName as agentName } from "@t3tools/client-runtime/state/provider-instance-display";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { parseCodexCliAuthorizationRequest } from "@t3tools/shared/codexAuthHandoff";
import { plaintextStorageQuestion } from "@t3tools/client-runtime/provider-sign-in";
import { vendorInstallerNote } from "@t3tools/client-runtime/provider-install";
import { vendorCliInstallCommand } from "@t3tools/shared/vendorCliInstall";
import type * as Atom from "effect/reactivity/Atom";
import { type M, msg, T, useGT, useMessages } from "gt-react";
import { CheckIcon, CopyIcon } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";

import { isWebUrl } from "@t3tools/shared/url";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";
import { ensureLocalApi } from "../../localApi";
import { cn } from "../../lib/utils";
import {
  agentSetupSteps,
  enqueueSetup,
  installOutcome,
  isAuthRunning,
  isInstallRunning,
  NO_SETUP_MARKS,
  ownInstallState,
  welcomeSetupStep,
  type AgentSetupMarks,
  type AgentSetupStep,
  type WelcomeSetupStep,
} from "../../onboarding/welcomeSetup.logic";
import { isFirstClassAgentDriver, welcomeAgentState } from "../../onboarding/welcomePage.logic";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useAtomCommand } from "../../state/use-atom-command";
import { waitForQuerySettled } from "../../state/waitForQuerySettled";
import { CommandBlock } from "../CommandBlock";
import { ProviderInstanceIcon } from "../chat/ProviderInstanceIcon";
import {
  ProviderAuthCredentialsForm,
  ProviderAuthPlaintextChoice,
} from "../settings/ProviderAuthenticationSection";
import { readProviderAuthCallbackMode } from "../settings/providerSignInRouting";
import { Button, InlineButton } from "../ui/button";
import { Input } from "../ui/input";

type ComputerSettings = Pick<ServerSettings, "providerInstances" | "projectSettingsOverrides">;
type Platform = "darwin" | "linux" | "windows" | "unknown";

const QUIET = { reportFailure: false, reportDefect: false } as const;
// How long Set up waits for the agent's status to show a finished step before it stops.
const STEP_SETTLE_TIMEOUT_MS = 45_000;

/**
 * Stops what a stopped start began, unless the agent's current start holds the same id: the
 * server gives a running install or sign-in to a second start too. Reads the holder again after
 * each wait, since a newer start can take over meanwhile.
 */
async function stopUnlessHeld(
  holder: () => Promise<string | null> | undefined,
  id: string,
  stop: () => unknown,
) {
  for (let held = holder(); held !== undefined;) {
    if ((await held) === id) return;
    const latest = holder();
    if (latest === held) break;
    held = latest;
  }
  stop();
}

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
          <div className="line-clamp-2 text-xs leading-relaxed break-words text-muted-foreground">
            {detail}
          </div>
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

function commandFailureMessage(result: AtomCommandResult<unknown, unknown>, m: M) {
  if (result._tag === "Success" || isAtomCommandInterrupted(result)) return null;
  const cause = squashAtomCommandFailure(result);
  return cause instanceof Error ? (thrownErrorMessage(cause, m) ?? cause.message) : null;
}

/**
 * Runs Set up for the Welcome page's agents. Set up queues agents and installs each one at once;
 * the page opens the first queued agent that still needs work, and its sign-in starts once its
 * sign-in step is current. Reads the latest status from the registry, because a step can finish
 * minutes after the click that asked for it.
 */
export function useWelcomeSetup({
  environmentId,
  setupModeLocked,
  turnOn,
  finished,
  onCancel,
}: {
  readonly environmentId: EnvironmentId;
  readonly setupModeLocked: (provider: ServerProvider) => boolean;
  readonly turnOn: (provider: ServerProvider) => Promise<boolean>;
  // Whether the agent's setup is done, which drops it from the queue.
  readonly finished: (instanceId: ProviderInstanceId) => boolean;
  readonly onCancel: (instanceId: ProviderInstanceId) => void;
}) {
  const m = useMessages();
  const gt = useGT();
  const startInstall = useAtomCommand(serverEnvironment.startProviderInstall, QUIET);
  const cancelInstall = useAtomCommand(serverEnvironment.cancelProviderInstall, QUIET);
  const startAuth = useAtomCommand(serverEnvironment.startProviderAuth, QUIET);
  const cancelAuth = useAtomCommand(serverEnvironment.cancelProviderAuth, QUIET);
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, QUIET);
  const [queue, setQueue] = useState<ReadonlyArray<ProviderInstanceId>>([]);
  // A finished agent leaves the queue, so a later status change offers Set up instead of reopening it.
  if (queue.some(finished)) setQueue(queue.filter((id) => !finished(id)));
  const [preparing, setPreparing] = useState<ReadonlySet<ProviderInstanceId>>(() => new Set());
  const [startingSignIn, setStartingSignIn] = useState<ReadonlySet<ProviderInstanceId>>(
    () => new Set(),
  );
  const [signInErrors, setSignInErrors] = useState<ReadonlyMap<ProviderInstanceId, string>>(
    () => new Map(),
  );
  // What each agent's latest install start returned, and why one could not start. Every instance
  // of a driver shares one install stream, so rows show only the install started here.
  const [installs, setInstalls] = useState<ReadonlyMap<ProviderInstanceId, ProviderInstallState>>(
    () => new Map(),
  );
  const [installErrors, setInstallErrors] = useState<ReadonlyMap<ProviderInstanceId, string>>(
    () => new Map(),
  );
  // Each agent's running Set up, which Cancel and the page closing stop.
  const controllersRef = useRef(new Map<ProviderInstanceId, AbortController>());
  // The agents whose sign-in already started for this Set up, or went to a terminal, so it starts
  // once by itself.
  const signInBegunRef = useRef(new Set<ProviderInstanceId>());
  // Counts each agent's stopped sign-ins, so work that resumes after one stops does not go on.
  const attemptsRef = useRef(new Map<ProviderInstanceId, number>());
  // The flow and operation ids each agent's current sign-in and install starts return.
  const heldFlowsRef = useRef(new Map<ProviderInstanceId, Promise<string | null>>());
  const heldInstallsRef = useRef(new Map<ProviderInstanceId, Promise<string | null>>());
  // Set once the page unmounts, so no sign-in starts on its behalf afterwards.
  const closedRef = useRef(false);
  // The sign-in method the user picked under Other ways to sign in.
  const [methods, setMethods] = useState<ReadonlyMap<ProviderInstanceId, string>>(() => new Map());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- ends the waits on server state when the page unmounts
  useEffect(() => {
    const controllers = controllersRef.current;
    closedRef.current = false;
    return () => {
      closedRef.current = true;
      for (const controller of controllers.values()) controller.abort();
    };
  }, []);

  const attemptOf = (instanceId: ProviderInstanceId) => attemptsRef.current.get(instanceId) ?? 0;

  const withId = <V,>(set: ReadonlySet<V>, id: V, on: boolean) => {
    const next = new Set(set);
    if (on) next.add(id);
    else next.delete(id);
    return next;
  };
  const withEntry = <V,>(
    map: ReadonlyMap<ProviderInstanceId, V>,
    id: ProviderInstanceId,
    value: V | undefined,
  ) => {
    const next = new Map(map);
    if (value === undefined) next.delete(id);
    else next.set(id, value);
    return next;
  };

  const authAtom = (instanceId: ProviderInstanceId) =>
    serverEnvironment.providerAuthState({ environmentId, input: { instanceId } });
  const installAtom = (instanceId: ProviderInstanceId) =>
    serverEnvironment.providerInstallState({ environmentId, input: { instanceId } });
  const readAuth = (instanceId: ProviderInstanceId) => {
    const result = appAtomRegistry.get(authAtom(instanceId));
    return result._tag === "Success" ? result.value : null;
  };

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

  // Resolves with the agent's status once `done` holds, or null when the wait is stopped.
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

  const install = async (provider: ServerProvider, signal: AbortSignal) => {
    const instanceId = provider.instanceId;
    const request = startInstall({ environmentId, input: { instanceId } });
    const runningId = (result: Awaited<typeof request>) =>
      result._tag === "Success" && isInstallRunning(result.value) ? result.value.operationId : null;
    heldInstallsRef.current.set(instanceId, request.then(runningId));
    setInstalls((current) => withEntry(current, instanceId, undefined));
    setInstallErrors((current) => withEntry(current, instanceId, undefined));
    const result = await request;
    // Cancel stops what this start began once it answers.
    if (signal.aborted) return false;
    if (result._tag !== "Success") {
      if (!isAtomCommandInterrupted(result)) {
        const message = commandFailureMessage(result, m) ?? gt`Could not install.`;
        setInstallErrors((current) => withEntry(current, instanceId, message));
      }
      return false;
    }
    setInstalls((current) => withEntry(current, instanceId, result.value));
    let seen = false;
    // Start can answer with a finished state, when there was nothing to run.
    const outcome = !isInstallRunning(result.value)
      ? installOutcome(result.value, null)
      : await waitForQuerySettled({
          registry: appAtomRegistry,
          atom: installAtom(instanceId),
          settle: (current) => {
            if (current?.operationId === result.value.operationId) {
              seen = true;
              return installOutcome(result.value, current);
            }
            // Antigravity's stream goes back to its managed runtime once this operation ends, so the
            // end itself can be missed. The agent's status then says if the CLI is there.
            return seen ? true : undefined;
          },
          signal,
        });
    // A finished install leaves the row to the agent's status; a failed one keeps its message.
    if (outcome === true) setInstalls((current) => withEntry(current, instanceId, undefined));
    return outcome === true;
  };

  // Turns the agent on and installs it. The step list shows how far it got.
  const prepare = async (instanceId: ProviderInstanceId, signal: AbortSignal) => {
    let snapshot = await waitFor(instanceId, ({ step }) => step !== "wait", signal);
    // Each pass takes one step; a step the status does not move past in time ends the run.
    for (let pass = 0; snapshot !== null && pass < 4; pass += 1) {
      const { provider, step } = snapshot;
      if (step === "turnOn") {
        if (!(await turnOn(provider))) return;
      } else if (step === "install") {
        // The server picks an install stream when it is subscribed, and Set up can have moved
        // Codex from its ChatGPT account installer to the CLI's since then.
        appAtomRegistry.refresh(installAtom(instanceId));
        if (!(await install(provider, signal))) return;
        void refreshProviders({ environmentId, input: { instanceId } });
      } else {
        return;
      }
      // The first status after a step can still be the old one, so wait for the step to change.
      snapshot = await waitFor(
        instanceId,
        (next) => next.step !== "wait" && next.step !== step,
        AbortSignal.any([signal, AbortSignal.timeout(STEP_SETTLE_TIMEOUT_MS)]),
      );
    }
  };

  const runPrepare = (instanceId: ProviderInstanceId) => {
    if (controllersRef.current.has(instanceId)) return;
    const controller = new AbortController();
    controllersRef.current.set(instanceId, controller);
    setPreparing((current) => withId(current, instanceId, true));
    void prepare(instanceId, controller.signal)
      .catch(() => undefined)
      .then(() => {
        if (controllersRef.current.get(instanceId) === controller) {
          controllersRef.current.delete(instanceId);
        }
        if (!controller.signal.aborted) {
          setPreparing((current) => withId(current, instanceId, false));
        }
      });
  };

  /** Queues agents in the order given and starts their installs at once. */
  const start = (instanceIds: ReadonlyArray<ProviderInstanceId>) => {
    // An agent already queued keeps its Set up, including a sign-in handed to a terminal.
    for (const id of instanceIds) if (!queue.includes(id)) signInBegunRef.current.delete(id);
    setQueue((current) => enqueueSetup(current, instanceIds));
    for (const id of instanceIds) runPrepare(id);
  };

  /** Tries the install again after it failed or stopped. */
  const retryInstall = (instanceId: ProviderInstanceId) => runPrepare(instanceId);

  const startSignIn = async (provider: ServerProvider, methodId: string | undefined) => {
    const instanceId = provider.instanceId;
    setStartingSignIn((current) => withId(current, instanceId, true));
    setSignInErrors((current) => withEntry(current, instanceId, undefined));
    const attempt = attemptOf(instanceId);
    const request = startAuth({
      environmentId,
      input: {
        instanceId,
        callbackMode: readProviderAuthCallbackMode(environmentId),
        ...(methodId ? { methodId } : {}),
      },
    });
    const runningId = (result: Awaited<typeof request>) =>
      result._tag === "Success" && isAuthRunning(result.value) ? result.value.flowId : null;
    heldFlowsRef.current.set(instanceId, request.then(runningId));
    const result = await request;
    setStartingSignIn((current) => withId(current, instanceId, false));
    if (attemptOf(instanceId) !== attempt) {
      // The stop could not see this flow while it was starting, so stop it now.
      const flowId = runningId(result);
      if (flowId !== null) {
        void stopUnlessHeld(
          () => heldFlowsRef.current.get(instanceId),
          flowId,
          () => cancelAuth({ environmentId, input: { instanceId, flowId } }),
        );
      }
      return;
    }
    if (result._tag === "Success" || isAtomCommandInterrupted(result)) return;
    const message =
      commandFailureMessage(result, m) ??
      gt`Could not start sign-in to ${{ agent: agentName(provider) }}.`;
    setSignInErrors((current) => withEntry(current, instanceId, message));
  };

  /** Starts the sign-in once per Set up, when its step becomes current. */
  const beginSignIn = (provider: ServerProvider) => {
    if (signInBegunRef.current.has(provider.instanceId)) return;
    signInBegunRef.current.add(provider.instanceId);
    void startSignIn(provider, methods.get(provider.instanceId));
  };

  // Resolves with why the running sign-in did not stop, or null once nothing runs.
  const cancelRunningSignIn = async (instanceId: ProviderInstanceId) => {
    attemptsRef.current.set(instanceId, attemptOf(instanceId) + 1);
    heldFlowsRef.current.delete(instanceId);
    const state = readAuth(instanceId);
    if (state === null || !isAuthRunning(state) || !state.flowId) return null;
    const result = await cancelAuth({ environmentId, input: { instanceId, flowId: state.flowId } });
    return result._tag === "Success" || isAtomCommandInterrupted(result)
      ? null
      : (commandFailureMessage(result, m) ?? gt`Could not sign in. Try again.`);
  };

  // Resolves true once nothing runs in the app and the agent is still open; a failure shows on the row.
  const stopRunningSignIn = async (instanceId: ProviderInstanceId) => {
    const stopping = cancelRunningSignIn(instanceId);
    const attempt = attemptOf(instanceId);
    const failure = await stopping;
    // Cancel or leaving the page can close the agent while the old sign-in stops.
    if (closedRef.current || attempt !== attemptOf(instanceId)) return false;
    if (failure !== null) {
      setSignInErrors((current) => withEntry(current, instanceId, failure));
      return false;
    }
    return true;
  };

  /** Restarts the sign-in with another method, such as an API key instead of the browser. */
  const switchMethod = async (provider: ServerProvider, methodId: string) => {
    const instanceId = provider.instanceId;
    // A sign-in that still runs would only be returned by a new start.
    if (!(await stopRunningSignIn(instanceId))) return;
    setMethods((current) => new Map(current).set(instanceId, methodId));
    await startSignIn(provider, methodId);
  };

  /** Stops the agent's install or sign-in and closes it, which opens the next queued agent. */
  const cancel = (instanceId: ProviderInstanceId) => {
    controllersRef.current.get(instanceId)?.abort();
    controllersRef.current.delete(instanceId);
    setPreparing((current) => withId(current, instanceId, false));
    setQueue((current) => current.filter((id) => id !== instanceId));
    // Only the install this page started: the stream can show another instance's install.
    const held = heldInstallsRef.current.get(instanceId);
    heldInstallsRef.current.delete(instanceId);
    void held?.then((operationId) => {
      if (operationId === null) return;
      return stopUnlessHeld(
        () => heldInstallsRef.current.get(instanceId),
        operationId,
        () => cancelInstall({ environmentId, input: { instanceId, operationId } }),
      );
    });
    void cancelRunningSignIn(instanceId);
    onCancel(instanceId);
  };

  /**
   * Hands the sign-in to a terminal: stops the one in the app, and it does not start again by
   * itself. Resolves true once nothing runs in the app, so the terminal does not start a second login.
   */
  const stopSignIn = (instanceId: ProviderInstanceId) => {
    signInBegunRef.current.add(instanceId);
    return stopRunningSignIn(instanceId);
  };

  return {
    queue,
    preparing,
    startingSignIn,
    signInErrors,
    installs,
    installErrors,
    methods,
    start,
    cancel,
    retryInstall,
    beginSignIn,
    restartSignIn: (provider: ServerProvider) =>
      void startSignIn(provider, methods.get(provider.instanceId)),
    switchMethod: (provider: ServerProvider, methodId: string) =>
      void switchMethod(provider, methodId),
    stopSignIn,
  };
}

export type WelcomeSetup = ReturnType<typeof useWelcomeSetup>;

/** Opens a sign-in page in the user's browser. Called straight from a click, so no popup blocker stops it. */
function openSignInPage(url: string) {
  if (!isWebUrl(url)) return Promise.reject(new Error("Not a web address."));
  return ensureLocalApi().shell.openExternal(url);
}

const megabytes = (bytes: number) => Math.round(bytes / 1_000_000);

/**
 * A guided agent's row on the Welcome page. Closed, it is one line with a status and an
 * action. Open, it lists the numbered steps to set the agent up, with one main action on the
 * current step.
 */
export function SetupAgentRow({
  environmentId,
  environmentLabel,
  provider,
  settings,
  phase,
  open,
  waiting,
  primary,
  canSetUp,
  terminalAvailable,
  platform,
  setup,
  onOpenTerminal,
  settingsLink,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly provider: ServerProvider;
  readonly settings: ComputerSettings | null | undefined;
  readonly phase: WelcomeSetupStep;
  readonly open: boolean;
  // Queued behind the open agent.
  readonly waiting: boolean;
  // The first agent to set up gets the filled Set up button.
  readonly primary: boolean;
  readonly canSetUp: boolean;
  // Whether this agent has a terminal command to fall back on.
  readonly terminalAvailable: boolean;
  readonly platform: Platform;
  readonly setup: WelcomeSetup;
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
  const started = setup.installs.get(instanceId);
  const install = started === undefined ? null : ownInstallState(started, installQuery.data);
  const auth = authQuery.data;
  const name = agentName(provider);
  const state = welcomeAgentState(provider, settings);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- starts the server's sign-in flow when its step becomes current, so the vendor's link is ready before the user presses Open
  useEffect(() => {
    if (open && phase === "signIn" && authQuery.isSuccess && !isAuthRunning(auth)) {
      setup.beginSignIn(provider);
    }
  }, [open, phase, authQuery.isSuccess, auth, setup, provider]);

  if (!open) {
    const installing = isInstallRunning(install);
    const installedLine =
      phase === "signIn" || phase === "terminalSignIn"
        ? gt`Installed · up next`
        : gt({ context: "agent setup status" })`Up next`;
    const detail =
      state === "ready" ? (
        provider.auth.label
      ) : installing ? (
        <InstallProgressText install={install} />
      ) : phase === "done" ? (
        (provider.compatibilityAdvisory?.message ??
        provider.unavailableReason ??
        provider.message ??
        null)
      ) : phase === "wait" ? (
        gt`Checking…`
      ) : waiting ? (
        installedLine
      ) : (
        gt`Not set up`
      );
    const trailing =
      state === "ready" ? (
        <ReadyMark />
      ) : waiting ? null : phase === "done" ? (
        settingsLink(
          provider.installed && provider.compatibilityAdvisory?.status === "broken"
            ? gt({ context: "verb, updates an agent CLI" })`Update`
            : gt`Details`,
        )
      ) : phase === "wait" ? null : (
        <Button
          size="xs"
          variant={primary ? "default" : "outline"}
          aria-label={gt`Set up ${{ agent: name }}`}
          disabled={!canSetUp}
          onClick={() => setup.start([instanceId])}
        >
          <T>Set up</T>
        </Button>
      );
    return <AgentRowLayout provider={provider} detail={detail} trailing={trailing} />;
  }

  return (
    <OpenAgentSetup
      key={auth?.flowId ?? "no-flow"}
      environmentId={environmentId}
      environmentLabel={environmentLabel}
      provider={provider}
      phase={phase}
      install={install}
      auth={auth}
      // Only a sign-in state that never loaded blocks the step; a later failure keeps its last state.
      authError={auth === null ? authQuery.error : null}
      onRetryAuth={authQuery.refresh}
      canSetUp={canSetUp}
      terminalAvailable={terminalAvailable}
      platform={platform}
      setup={setup}
      onOpenTerminal={onOpenTerminal}
    />
  );
}

function InstallProgressText({ install }: { readonly install: ProviderInstallState | null }) {
  const gt = useGT();
  if (install === null || install.totalBytes === null) return gt`Installing…`;
  return gt`Installing · ${{ downloaded: megabytes(install.downloadedBytes) }} of ${{ total: megabytes(install.totalBytes) }} MB`;
}

// Keyed by the sign-in flow, so what the user did on one sign-in never carries to the next.
function OpenAgentSetup({
  environmentId,
  environmentLabel,
  provider,
  phase,
  install,
  auth,
  authError,
  onRetryAuth,
  canSetUp,
  terminalAvailable,
  platform,
  setup,
  onOpenTerminal,
}: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly provider: ServerProvider;
  readonly phase: WelcomeSetupStep;
  readonly install: ProviderInstallState | null;
  readonly auth: ProviderAuthState | null;
  readonly authError: string | null;
  readonly onRetryAuth: () => void;
  readonly canSetUp: boolean;
  readonly terminalAvailable: boolean;
  readonly platform: Platform;
  readonly setup: WelcomeSetup;
  readonly onOpenTerminal: () => void;
}) {
  const gt = useGT();
  const instanceId = provider.instanceId;
  const name = agentName(provider);
  const [marks, setMarks] = useState<AgentSetupMarks>(NO_SETUP_MARKS);
  const { steps, current } = agentSetupSteps({
    phase,
    auth,
    marks,
    canAuthenticate: provider.setup?.canAuthenticate === true,
  });
  const shown = Math.min(current, steps.length - 1);
  return (
    <div>
      <AgentRowLayout
        provider={provider}
        detail={
          <span className="inline-flex items-center gap-2">
            {gt`Step ${{ step: shown + 1 }} of ${{ total: steps.length }}`}
            <span className="inline-flex gap-0.5" aria-hidden>
              {steps.map((step, index) => (
                <span
                  key={step.kind}
                  className={cn(
                    "h-0.5 w-4 rounded-full",
                    index < current
                      ? "bg-success"
                      : index === current
                        ? "bg-foreground"
                        : "bg-border",
                  )}
                />
              ))}
            </span>
          </span>
        }
        trailing={
          <Button
            size="xs"
            variant="outline"
            aria-label={gt`Cancel setup: ${{ agent: name }}`}
            onClick={() => setup.cancel(instanceId)}
          >
            <T>Cancel</T>
          </Button>
        }
      />
      <ol className="mb-3 ml-8 grid gap-3 pt-1">
        {steps.map((step, index) => (
          <StepItem
            key={step.kind}
            number={index + 1}
            status={index < current ? "done" : index === current ? "current" : "todo"}
          >
            <StepBody
              step={step}
              status={index < current ? "done" : index === current ? "current" : "todo"}
              environmentId={environmentId}
              environmentLabel={environmentLabel}
              provider={provider}
              install={install}
              auth={auth}
              authError={authError}
              onRetryAuth={onRetryAuth}
              marks={marks}
              onMark={(mark) => setMarks((currentMarks) => ({ ...currentMarks, [mark]: true }))}
              canSetUp={canSetUp}
              terminalAvailable={terminalAvailable}
              platform={platform}
              setup={setup}
              onOpenTerminal={onOpenTerminal}
            />
          </StepItem>
        ))}
      </ol>
    </div>
  );
}

type StepStatus = "done" | "current" | "todo";

function StepItem({
  number,
  status,
  children,
}: {
  readonly number: number;
  readonly status: StepStatus;
  readonly children: ReactNode;
}) {
  return (
    <li
      className={cn("flex gap-3 text-sm", status === "todo" && "opacity-45")}
      aria-current={status === "current" ? "step" : undefined}
    >
      <span
        className={cn(
          "flex size-5 shrink-0 items-center justify-center rounded-full text-xs tabular-nums",
          status === "done"
            ? "text-success-foreground"
            : status === "current"
              ? "bg-foreground font-semibold text-background"
              : "border border-border text-muted-foreground",
        )}
      >
        {status === "done" ? <CheckIcon className="size-3.5" /> : number}
      </span>
      <div className="min-w-0 flex-1">{children}</div>
    </li>
  );
}

function StepTitle({ children, done }: { readonly children: ReactNode; readonly done: boolean }) {
  return (
    <p className={cn("leading-5 text-foreground", done ? "font-normal" : "font-medium")}>
      {children}
    </p>
  );
}

function StepText({
  children,
  dir,
}: {
  readonly children: ReactNode;
  readonly dir?: ReturnType<typeof textDirection>;
}) {
  return (
    <p dir={dir} className="mt-0.5 text-muted-foreground">
      {children}
    </p>
  );
}

function StepActions({ children }: { readonly children: ReactNode }) {
  return <div className="mt-2 flex flex-wrap items-center gap-x-3 gap-y-2">{children}</div>;
}

function StepBody({
  step,
  status,
  environmentId,
  environmentLabel,
  provider,
  install,
  auth,
  authError,
  onRetryAuth,
  marks,
  onMark,
  canSetUp,
  terminalAvailable,
  platform,
  setup,
  onOpenTerminal,
}: {
  readonly step: AgentSetupStep;
  readonly status: StepStatus;
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly provider: ServerProvider;
  readonly install: ProviderInstallState | null;
  readonly auth: ProviderAuthState | null;
  // Why the sign-in state could not load; the sign-in waits for it.
  readonly authError: string | null;
  readonly onRetryAuth: () => void;
  readonly marks: AgentSetupMarks;
  readonly onMark: (mark: keyof AgentSetupMarks) => void;
  readonly canSetUp: boolean;
  readonly terminalAvailable: boolean;
  readonly platform: Platform;
  readonly setup: WelcomeSetup;
  readonly onOpenTerminal: () => void;
}) {
  const m = useMessages();
  const gt = useGT();
  const instanceId = provider.instanceId;
  const name = agentName(provider);
  const respond = useAtomCommand(serverEnvironment.respondProviderAuth, QUIET);
  const complete = useAtomCommand(serverEnvironment.completeProviderAuth, QUIET);
  const [error, setError] = useState<string | null>(null);
  // A sign-in page the shell could not open, which the user can copy instead.
  const [unopenedUrl, setUnopenedUrl] = useState<string | null>(null);
  // A copied link opens the page by hand, so the code step can follow.
  const { copyToClipboard, isCopied } = useCopyToClipboard({ onCopy: () => onMark("opened") });
  const [pending, setPending] = useState(false);
  const [showCommand, setShowCommand] = useState(false);
  const receivingCallbackRef = useRef<string | null>(null);
  const done = status === "done";
  const current = status === "current";
  const flowId = auth?.flowId ?? null;
  const disabled = !canSetUp || pending;

  const activeBrowserUrl =
    auth?.interaction?.type === "browser" &&
    auth.interaction.acceptsCallback === true &&
    flowId !== null &&
    typeof window !== "undefined" &&
    window.desktopBridge?.receiveProviderAuthCallback !== undefined &&
    parseCodexCliAuthorizationRequest(auth.interaction.url) !== null &&
    readProviderAuthCallbackMode(environmentId) === "client"
      ? auth.interaction.url
      : null;

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- cancels the desktop loopback callback listener when the active sign-in URL changes or unmounts
  useEffect(() => {
    if (activeBrowserUrl === null) return;
    return () => {
      if (receivingCallbackRef.current === activeBrowserUrl) {
        receivingCallbackRef.current = null;
      }
      void window.desktopBridge
        ?.cancelProviderAuthCallback(activeBrowserUrl)
        .catch(() => undefined);
    };
  }, [activeBrowserUrl]);

  const send = async (command: () => Promise<AtomCommandResult<unknown, unknown>>) => {
    setPending(true);
    setError(null);
    const result = await command();
    setPending(false);
    if (result._tag === "Success") return true;
    if (!isAtomCommandInterrupted(result)) {
      setError(commandFailureMessage(result, m) ?? gt`Could not sign in. Try again.`);
    }
    return false;
  };

  const unopenedMessage = gt`Could not open the sign-in page. Copy the link and open it in your browser.`;
  const handleDesktopCodexCallback = async (url: string, activeFlowId: string) => {
    const receive = window.desktopBridge?.receiveProviderAuthCallback;
    if (!receive) return;
    if (receivingCallbackRef.current === url) {
      openSignInPage(url).catch(() => {
        setError(unopenedMessage);
        setUnopenedUrl(url);
      });
      return;
    }
    receivingCallbackRef.current = url;
    onMark("opened");
    let callbackUrl: string;
    try {
      callbackUrl = await receive(url);
    } catch {
      if (receivingCallbackRef.current === url) {
        receivingCallbackRef.current = null;
        setError(gt`Could not finish sign-in automatically. Paste the redirect URL below.`);
      }
      return;
    }
    if (receivingCallbackRef.current !== url) return;
    receivingCallbackRef.current = null;
    await send(() =>
      complete({ environmentId, input: { instanceId, flowId: activeFlowId, callbackUrl } }),
    );
  };
  // Opens the page in the click itself and moves on once it opened; a consent the server asks for follows.
  const openPage = (url: string) => {
    setError(null);
    setUnopenedUrl(null);
    if (activeBrowserUrl === url && flowId !== null) {
      void handleDesktopCodexCallback(url, flowId);
      return;
    }
    openSignInPage(url).then(
      () => onMark("opened"),
      () => {
        setError(unopenedMessage);
        setUnopenedUrl(url);
      },
    );
    const interaction = auth?.interaction;
    if (interaction?.type === "browser" && interaction.requiresConsent && flowId) {
      void send(() =>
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
    }
  };

  const otherWays = current ? (
    <OtherWaysToSignIn
      auth={auth}
      activeMethod={setup.methods.get(instanceId) ?? null}
      disabled={disabled}
      terminalAvailable={terminalAvailable}
      onPickMethod={(methodId) => setup.switchMethod(provider, methodId)}
      onUseTerminal={() => {
        void setup.stopSignIn(instanceId).then((stopped) => {
          if (stopped) onOpenTerminal();
        });
      }}
    />
  ) : null;
  // A method switch whose old sign-in did not stop reports here.
  const shownError = error ?? setup.signInErrors.get(instanceId) ?? null;
  const errorLine = shownError ? (
    <p role="alert" className="mt-1 text-xs text-destructive">
      {shownError}
    </p>
  ) : null;
  const copyLink =
    unopenedUrl !== null ? (
      <Button size="xs" variant="outline" onClick={() => copyToClipboard(unopenedUrl, undefined)}>
        {isCopied ? <CheckIcon /> : <CopyIcon />}
        <T>Copy link</T>
      </Button>
    ) : null;

  switch (step.kind) {
    case "install":
    case "terminalInstall": {
      if (done) {
        return (
          <StepTitle done>
            {provider.version
              ? gt`Installed · ${{ version: provider.version }}`
              : gt({ context: "agent setup step" })`Installed`}
          </StepTitle>
        );
      }
      const title = <StepTitle done={false}>{gt`Install ${{ agent: name }}`}</StepTitle>;
      if (!current) return title;
      if (step.kind === "terminalInstall") {
        return (
          <>
            {title}
            <StepText>
              <T>This server cannot install it for you. Install it in a terminal here.</T>
            </StepText>
            <StepActions>
              <Button size="xs" disabled={!terminalAvailable} onClick={onOpenTerminal}>
                <T>Open terminal</T>
              </Button>
            </StepActions>
          </>
        );
      }
      const running = isInstallRunning(install);
      const startError = setup.installErrors.get(instanceId) ?? null;
      const failed = startError !== null || install?.phase === "failed";
      const installerNote = vendorInstallerNote(provider, install);
      const command = isFirstClassAgentDriver(provider.driver)
        ? vendorCliInstallCommand(provider.driver, platform)
        : null;
      return (
        <>
          {title}
          {running && install?.totalBytes ? (
            <div className="mt-2 h-0.5 w-48 max-w-full rounded-full bg-border">
              <div
                className="h-0.5 rounded-full bg-foreground"
                style={{
                  width: `${Math.min(100, Math.round((install.downloadedBytes / install.totalBytes) * 100))}%`,
                }}
              />
            </div>
          ) : null}
          {failed ? (
            <p role="alert" className="mt-0.5 text-destructive">
              {startError ?? install?.message ?? gt`Could not install.`}
            </p>
          ) : (
            <>
              {running ? (
                <StepText>
                  <InstallProgressText install={install} />
                </StepText>
              ) : setup.preparing.has(instanceId) ? (
                <StepText>{gt`Starting the official installer…`}</StepText>
              ) : null}
            </>
          )}
          {installerNote === null ? null : (
            <StepText dir={textDirection(m(installerNote))}>{m(installerNote)}</StepText>
          )}
          <StepActions>
            {!running && !setup.preparing.has(instanceId) ? (
              <Button size="xs" disabled={!canSetUp} onClick={() => setup.retryInstall(instanceId)}>
                {failed ? gt`Retry` : gt({ context: "verb, installs an agent CLI" })`Install`}
              </Button>
            ) : null}
            {command !== null ? (
              <InlineButton tone="muted" onClick={() => setShowCommand((shownNow) => !shownNow)}>
                {showCommand ? gt`Hide command` : gt`Show command`}
              </InlineButton>
            ) : null}
          </StepActions>
          {showCommand && command !== null ? (
            <div className="mt-2">
              <CommandBlock command={command} />
            </div>
          ) : null}
        </>
      );
    }
    case "terminalSignIn": {
      const title = <StepTitle done={done}>{gt`Sign in to ${{ agent: name }}`}</StepTitle>;
      if (!current) return title;
      return (
        <>
          {title}
          <StepText>
            <T>Sign in from a terminal here. This page updates when you are done.</T>
          </StepText>
          <StepActions>
            <Button size="xs" disabled={!terminalAvailable} onClick={onOpenTerminal}>
              <T>Open terminal</T>
            </Button>
          </StepActions>
        </>
      );
    }
    case "signIn": {
      const title = <StepTitle done={done}>{gt`Sign in to ${{ agent: name }}`}</StepTitle>;
      if (!current) return title;
      const startError = setup.signInErrors.get(instanceId) ?? null;
      const starting = setup.startingSignIn.has(instanceId);
      const failed = startError !== null || step.status === "failed";
      // An idle sign-in is about to start by itself; only a failed or cancelled one needs a click.
      const canRestart = !starting && (failed || step.status === "stopped");
      if (authError !== null) {
        return (
          <>
            {title}
            <p role="alert" className="mt-0.5 text-destructive">
              {authError}
            </p>
            <StepActions>
              <Button size="xs" onClick={onRetryAuth}>
                {gt`Retry`}
              </Button>
              {otherWays}
            </StepActions>
          </>
        );
      }
      return (
        <>
          {title}
          {failed ? (
            <p role="alert" className="mt-0.5 text-destructive">
              {startError ?? step.message ?? gt`Could not sign in.`}
            </p>
          ) : (
            <StepText>
              {step.message ??
                (step.status === "verifying"
                  ? gt`Checking your sign-in…`
                  : step.status === "stopped" && !starting
                    ? gt`Sign-in stopped.`
                    : gt`Getting the sign-in page ready…`)}
            </StepText>
          )}
          <StepActions>
            {canRestart ? (
              <Button size="xs" disabled={disabled} onClick={() => setup.restartSignIn(provider)}>
                <T>Start again</T>
              </Button>
            ) : null}
            {otherWays}
          </StepActions>
        </>
      );
    }
    case "openPage": {
      const host = step.host ?? gt`the sign-in page`;
      // A copied link moves on to the code, but only the user can open it.
      if (done && unopenedUrl !== null) {
        return (
          <>
            <StepTitle done>{gt`Sign in at ${{ host }}`}</StepTitle>
            <StepText>{unopenedMessage}</StepText>
            <StepActions>{copyLink}</StepActions>
          </>
        );
      }
      if (done) {
        return (
          <StepTitle done>
            {gt`${{ host }} opened`}{" "}
            <span className="text-muted-foreground">
              ·{" "}
              <InlineButton tone="muted" onClick={() => openPage(step.url)}>
                <T>Open again</T>
              </InlineButton>
            </span>
          </StepTitle>
        );
      }
      const title = <StepTitle done={false}>{gt`Sign in at ${{ host }}`}</StepTitle>;
      if (!current) return title;
      return (
        <>
          {title}
          <StepText>
            {marks.opened
              ? gt`Finish signing in at ${{ host }}. This page updates when you are done.`
              : gt`This opens ${{ host }} in a new tab. Sign in with your account, then come back here.`}
          </StepText>
          <StepActions>
            {marks.opened ? (
              <InlineButton tone="muted" onClick={() => openPage(step.url)}>
                <T>Open again</T>
              </InlineButton>
            ) : (
              <Button size="xs" disabled={disabled} onClick={() => openPage(step.url)}>
                {gt`Open ${{ host }}`}
              </Button>
            )}
            {copyLink}
            {otherWays}
          </StepActions>
          {errorLine}
        </>
      );
    }
    case "pasteCode": {
      const host = step.host ?? gt`the sign-in page`;
      const isRedirectUrl = step.via.type === "complete" && provider.driver !== "claudeAgent";
      const title = (
        <StepTitle done={done}>
          {isRedirectUrl ? gt`Paste the redirect URL` : gt`Paste the code`}
        </StepTitle>
      );
      if (!current || flowId === null) return title;
      const via = step.via;
      const submit = (code: string) =>
        via.type === "complete"
          ? send(() =>
              complete({ environmentId, input: { instanceId, flowId, callbackUrl: code } }),
            )
          : send(() =>
              respond({
                environmentId,
                input: {
                  instanceId,
                  flowId,
                  interactionId: via.interactionId,
                  response: { type: "credentials", values: { [via.fields[0]!.name]: code } },
                },
              }),
            );
      return (
        <>
          {title}
          <StepText>
            {isRedirectUrl ? (
              <T>If the final localhost page does not load, paste its full URL here.</T>
            ) : (
              gt`${{ host }} shows a code when you finish. Paste it here.`
            )}
          </StepText>
          {via.type === "respond" && via.fields.length !== 1 ? (
            <ProviderAuthCredentialsForm
              fields={via.fields}
              disabled={disabled}
              submitLabel={gt`Finish`}
              onSubmit={(values) =>
                send(() =>
                  respond({
                    environmentId,
                    input: {
                      instanceId,
                      flowId,
                      interactionId: via.interactionId,
                      response: { type: "credentials", values },
                    },
                  }),
                )
              }
            />
          ) : (
            <CodeForm
              placeholder={
                isRedirectUrl ? gt`Paste the URL from the sign-in tab` : gt`Code from ${{ host }}`
              }
              disabled={disabled || auth?.phase === "verifying"}
              onSubmit={submit}
            />
          )}
          <StepActions>{otherWays}</StepActions>
          {errorLine}
        </>
      );
    }
    case "copyCode":
      return (
        <CopyCodeStep
          code={step.code}
          done={done}
          current={current}
          onCopied={() => onMark("copied")}
          otherWays={otherWays}
          error={errorLine}
        />
      );
    case "enterCode": {
      const host = step.host ?? gt`the sign-in page`;
      const title = <StepTitle done={done}>{gt`Enter it at ${{ host }}`}</StepTitle>;
      if (!current) return title;
      return (
        <>
          {title}
          <StepText>
            {marks.opened
              ? gt`Finish at ${{ host }}. This page updates when you are done.`
              : gt`This opens ${{ host }} in a new tab. Paste your code there.`}
          </StepText>
          {/* The one place the Welcome page names ChatGPT: Codex's device code needs this setting. */}
          {provider.driver === "codex" ? (
            <p className="mt-1 text-xs text-muted-foreground">
              <T>First time? Turn on device code sign-in in ChatGPT security settings.</T>
            </p>
          ) : null}
          <StepActions>
            {marks.opened ? (
              <InlineButton tone="muted" onClick={() => openPage(step.url)}>
                <T>Open again</T>
              </InlineButton>
            ) : (
              <Button size="xs" disabled={disabled} onClick={() => openPage(step.url)}>
                {gt`Open ${{ host }}`}
              </Button>
            )}
            {copyLink}
            {otherWays}
          </StepActions>
          {errorLine}
        </>
      );
    }
    case "credentials": {
      const title = <StepTitle done={done}>{gt`Sign in to ${{ agent: name }}`}</StepTitle>;
      if (!current || flowId === null) return title;
      return (
        <>
          {title}
          <ProviderAuthCredentialsForm
            key={step.interactionId}
            fields={step.fields}
            disabled={disabled}
            submitLabel={gt`Finish`}
            onSubmit={(values) =>
              send(() =>
                respond({
                  environmentId,
                  input: {
                    instanceId,
                    flowId,
                    interactionId: step.interactionId,
                    response: { type: "credentials", values },
                  },
                }),
              )
            }
          />
          <StepActions>{otherWays}</StepActions>
          {errorLine}
        </>
      );
    }
    case "plaintextStorage": {
      const title = <StepTitle done={done}>{gt`Save your sign-in`}</StepTitle>;
      if (!current || flowId === null) return title;
      const question = m(plaintextStorageQuestion(name, environmentLabel));
      return (
        <>
          {title}
          <StepText dir={textDirection(question)}>{question}</StepText>
          <StepActions>
            <ProviderAuthPlaintextChoice
              size="xs"
              disabled={disabled}
              onChoose={(allow) =>
                void send(() =>
                  respond({
                    environmentId,
                    input: {
                      instanceId,
                      flowId,
                      interactionId: step.interactionId,
                      response: { type: "plaintextStorage", allow },
                    },
                  }),
                )
              }
            />
          </StepActions>
          {errorLine}
        </>
      );
    }
  }
}

function CopyCodeStep({
  code,
  done,
  current,
  onCopied,
  otherWays,
  error,
}: {
  readonly code: string;
  readonly done: boolean;
  readonly current: boolean;
  readonly onCopied: () => void;
  readonly otherWays: ReactNode;
  readonly error: ReactNode;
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
  if (done) {
    return (
      <StepTitle done>
        {gt`Your code`} <code className="font-mono text-foreground select-all">{code}</code>
      </StepTitle>
    );
  }
  const title = <StepTitle done={false}>{gt`Copy your code`}</StepTitle>;
  if (!current) return title;
  return (
    <>
      {title}
      <code className="mt-1 block font-mono text-2xl tracking-widest text-foreground select-all">
        {code}
      </code>
      {error}
      <StepActions>
        <Button
          size="xs"
          onClick={() => {
            copyToClipboard(code, undefined);
            onCopied();
          }}
        >
          {isCopied ? <CheckIcon /> : <CopyIcon />}
          <T>Copy code</T>
        </Button>
        {otherWays}
      </StepActions>
    </>
  );
}

/** A pasted sign-in code. Sends the value and nothing else; it is never logged. */
function CodeForm({
  placeholder,
  disabled,
  onSubmit,
}: {
  readonly placeholder: string;
  readonly disabled: boolean;
  readonly onSubmit: (code: string) => Promise<boolean>;
}) {
  const gt = useGT();
  const [code, setCode] = useState("");
  return (
    <form
      className="mt-2 flex max-w-md gap-2"
      onSubmit={(event) => {
        event.preventDefault();
        const value = code.trim();
        if (!value) return;
        void onSubmit(value).then((sent) => {
          if (sent) setCode("");
        });
      }}
    >
      <Input
        size="sm"
        type="password"
        autoComplete="off"
        aria-label={placeholder}
        placeholder={placeholder}
        value={code}
        disabled={disabled}
        maxLength={16_384}
        onChange={(event) => setCode(event.target.value)}
      />
      <Button type="submit" size="sm" disabled={disabled || !code.trim()}>
        {gt`Finish`}
      </Button>
    </form>
  );
}

/**
 * The quiet way out of the current sign-in: the server's other methods, such as an API key, and
 * a terminal. Picking a method restarts the sign-in with it.
 */
function OtherWaysToSignIn({
  auth,
  activeMethod,
  disabled,
  terminalAvailable,
  onPickMethod,
  onUseTerminal,
}: {
  readonly auth: ProviderAuthState | null;
  // The method the user picked; the server's first method until then.
  readonly activeMethod: string | null;
  readonly disabled: boolean;
  readonly terminalAvailable: boolean;
  readonly onPickMethod: (methodId: string) => void;
  readonly onUseTerminal: () => void;
}) {
  const [open, setOpen] = useState(false);
  const methods = auth?.methods ?? [];
  const active = activeMethod ?? methods[0]?.id ?? null;
  const others = methods.filter((method) => method.id !== active);
  if (others.length === 0 && !terminalAvailable) return null;
  if (!open) {
    return (
      <InlineButton tone="muted" aria-expanded={false} onClick={() => setOpen(true)}>
        <T>Other ways to sign in</T>
      </InlineButton>
    );
  }
  return (
    <span className="flex basis-full flex-wrap items-center gap-2">
      {others.map((method) => (
        <Button
          key={method.id}
          size="xs"
          variant="outline"
          disabled={disabled}
          onClick={() => {
            setOpen(false);
            onPickMethod(method.id);
          }}
        >
          {method.name}
        </Button>
      ))}
      {terminalAvailable ? (
        <Button size="xs" variant="outline" disabled={disabled} onClick={onUseTerminal}>
          <T>Use a terminal</T>
        </Button>
      ) : null}
    </span>
  );
}

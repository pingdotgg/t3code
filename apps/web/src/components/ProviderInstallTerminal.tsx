import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ServerConfig, ServerProvider } from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { resolveProviderInstallCommand } from "@t3tools/client-runtime/provider-install-commands";
import { resolveProviderInstanceDisplayName } from "@t3tools/client-runtime/state/provider-instance-display";
import { AuthTerminalOperateScope, ThreadId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { TerminalIcon, XIcon } from "lucide-react";
import { T, useGT, Var } from "gt-react";
import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from "react";

import { TYPOGRAPHY_ADVANCED_STORAGE_KEY } from "../appearanceFonts";
import { useLocalStorage } from "../hooks/useLocalStorage";
import { cn, randomUUID } from "../lib/utils";
import { serverEnvironment } from "../state/server";
import { readEnvironmentScope, useEnvironmentScope } from "../state/session";
import { terminalEnvironment } from "../state/terminal";
import { useThreadRunningTerminalIds } from "../state/terminalSessions";
import { useAtomCommand } from "../state/use-atom-command";
import { CommandBlock } from "./CommandBlock";
import { TerminalViewport } from "./ThreadTerminalDrawer";
import { Button } from "./ui/button";

// Onboarding and provider settings share one setup thread, so a setup terminal never lands in a
// user's thread.
const PROVIDER_SETUP_THREAD_ID = ThreadId.make("onboarding-agent-setup");

export interface ProviderTerminalSession {
  readonly environmentId: EnvironmentId;
  readonly driver: ServerProvider["driver"];
  readonly providerInstanceId: ServerProvider["instanceId"];
  // Sign-in needs the instance's home and credentials; installers run without them, since a
  // vendor script should never see stored API keys.
  readonly signIn: boolean;
  readonly cwd: string;
  readonly command: string;
  readonly keybindings: ServerConfig["keybindings"];
}

/** Whether a command is still running in a provider setup terminal on this environment. */
export function useProviderSetupCommandRunning(environmentId: EnvironmentId): boolean {
  return (
    useThreadRunningTerminalIds({ environmentId, threadId: PROVIDER_SETUP_THREAD_ID }).length > 0
  );
}

export function ProviderTerminalAction({
  name,
  signIn,
  disabled,
  onClick,
}: {
  readonly name: string;
  readonly signIn: boolean;
  readonly disabled: boolean;
  readonly onClick: () => void;
}) {
  const gt = useGT();
  const label = signIn ? gt("Sign in") : gt("Install");
  return (
    <Button
      size="xs"
      variant="outline"
      aria-label={gt("{action}: {agent}", { action: label, agent: name })}
      disabled={disabled}
      onClick={onClick}
    >
      <TerminalIcon className="size-3.5" />
      {label}
    </Button>
  );
}

export function ProviderInstallTerminal({
  session,
  onCommandFinished,
  onClose,
}: {
  readonly session: ProviderTerminalSession;
  readonly onCommandFinished: () => void;
  readonly onClose: () => void;
}) {
  const { command, cwd, driver, environmentId, keybindings } = session;
  const providerInstanceId = session.signIn ? session.providerInstanceId : undefined;
  const canOperateTerminal = useEnvironmentScope(environmentId, AuthTerminalOperateScope);
  const gt = useGT();
  const [advancedTypography] = useLocalStorage(
    TYPOGRAPHY_ADVANCED_STORAGE_KEY,
    false,
    Schema.Boolean,
  );
  const openTerminal = useAtomCommand(terminalEnvironment.open, { reportFailure: false });
  const writeTerminal = useAtomCommand(terminalEnvironment.write, { reportFailure: false });
  const closeTerminal = useAtomCommand(terminalEnvironment.close, { reportFailure: false });
  const setupQueueRef = useRef(Promise.resolve());
  const setupGenerationRef = useRef(0);
  const activeSetupGenerationRef = useRef<number | null>(null);
  const typedGenerationRef = useRef<number | null>(null);
  const [terminalId] = useState(() => `provider-setup-${driver}-${randomUUID()}`);
  const threadRef = scopeThreadRef(environmentId, PROVIDER_SETUP_THREAD_ID);
  const [setupAttempt, setSetupAttempt] = useState(0);
  const [setupState, setSetupState] = useState<
    "preparing" | "opened" | "ready" | "openFailed" | "writeFailed"
  >("preparing");
  const terminalReady =
    setupState === "opened" || setupState === "ready" || setupState === "writeFailed";
  const commandRunning = useThreadRunningTerminalIds({
    environmentId,
    threadId: PROVIDER_SETUP_THREAD_ID,
  }).includes(terminalId);
  const commandStartedRef = useRef(false);
  // Three lines fit the typed command; the installer's output gets room once it runs. Enter also
  // counts, since PowerShell runs `irm | iex` in-process and never reports a subprocess.
  const [expanded, setExpanded] = useState(false);
  if (commandRunning && !expanded) setExpanded(true);
  const handleCommandFinished = useEffectEvent(onCommandFinished);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the shell stays open after an install or sign-in, so its command exiting is the only signal to check the agent again
  useEffect(() => {
    if (commandRunning) {
      commandStartedRef.current = true;
    } else if (commandStartedRef.current) {
      commandStartedRef.current = false;
      handleCommandFinished();
    }
  }, [commandRunning]);

  // Type only once the PTY matches the viewport; resizing after typing makes the shell redraw wrapped lines twice.
  const handleTerminalResized = useEffectEvent(() => {
    const generation = activeSetupGenerationRef.current;
    if (generation === null || typedGenerationRef.current === generation) return;
    typedGenerationRef.current = generation;
    setupQueueRef.current = setupQueueRef.current.then(async () => {
      if (activeSetupGenerationRef.current !== generation) return;
      if (!readEnvironmentScope(environmentId, AuthTerminalOperateScope)) {
        setSetupState("writeFailed");
        return;
      }
      const wrote = await writeTerminal({
        environmentId,
        input: { threadId: PROVIDER_SETUP_THREAD_ID, terminalId, data: command },
      });
      if (activeSetupGenerationRef.current !== generation) return;
      setSetupState(wrote._tag === "Success" ? "ready" : "writeFailed");
    });
  });

  // StrictMode can finish a cancelled open after replacement setup; it must not close or pre-type into that
  // session.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens the setup PTY and closes it on cleanup
  useEffect(() => {
    const generation = setupGenerationRef.current + 1;
    setupGenerationRef.current = generation;
    activeSetupGenerationRef.current = generation;
    // oxlint-disable-next-line react/set-state-in-effect -- A retry or a new command reopens the terminal, which shows as preparing until the open settles.
    setSetupState("preparing");

    setupQueueRef.current = setupQueueRef.current.then(async () => {
      if (activeSetupGenerationRef.current !== generation) return;
      if (!readEnvironmentScope(environmentId, AuthTerminalOperateScope)) {
        setSetupState("openFailed");
        return;
      }
      const opened = await openTerminal({
        environmentId,
        input: {
          threadId: PROVIDER_SETUP_THREAD_ID,
          terminalId,
          cwd,
          ...(providerInstanceId ? { providerInstanceId } : {}),
        },
      });
      if (activeSetupGenerationRef.current !== generation) return;
      setSetupState(opened._tag === "Success" ? "opened" : "openFailed");
    });

    // Revocation leaves the PTY running; close only while terminal access remains.
    return () => {
      if (activeSetupGenerationRef.current === generation) {
        activeSetupGenerationRef.current = null;
      }
      setupQueueRef.current = setupQueueRef.current.then(async () => {
        if (!readEnvironmentScope(environmentId, AuthTerminalOperateScope)) return;
        await closeTerminal({
          environmentId,
          input: { threadId: PROVIDER_SETUP_THREAD_ID, terminalId, deleteHistory: true },
        });
      });
    };
  }, [
    closeTerminal,
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- A new command or Retry restarts the setup session with a fresh shell.
    command,
    cwd,
    environmentId,
    openTerminal,
    providerInstanceId,
    setupAttempt,
    terminalId,
  ]);

  const notice = !canOperateTerminal ? (
    gt("This connection cannot control terminals.")
  ) : setupState === "writeFailed" ? (
    <T>
      Run{" "}
      <code className="rounded bg-muted px-1 font-mono">
        <Var>{command}</Var>
      </code>{" "}
      in this terminal.
    </T>
  ) : setupState === "openFailed" ? (
    gt("Could not open the setup terminal.")
  ) : null;

  return (
    <div className="mt-2 grid gap-1.5">
      <div
        data-thread-terminal-drawer
        className={cn(
          "relative overflow-hidden rounded-md border border-border bg-(--terminal-background) pr-8 text-foreground sm:pr-7",
          expanded ? "h-44" : "h-16",
        )}
        onKeyDownCapture={(event) => {
          if (event.key === "Enter") setExpanded(true);
        }}
      >
        {terminalReady ? (
          <TerminalViewport
            threadRef={threadRef}
            threadId={PROVIDER_SETUP_THREAD_ID}
            terminalId={terminalId}
            terminalLabel={gt("Install {agent}", { agent: driver })}
            cwd={cwd}
            {...(providerInstanceId ? { providerInstanceId } : {})}
            advancedTypography={advancedTypography}
            onSessionExited={onClose}
            onResized={handleTerminalResized}
            autoFocus
            visible
            keybindings={keybindings}
          />
        ) : null}
        <Button
          size="icon-xs"
          variant="ghost-muted"
          className="absolute top-1 right-1 z-10"
          aria-label={gt("Close terminal")}
          // Without the grant the shell cannot be closed, and dropping it here would orphan it.
          disabled={!canOperateTerminal}
          onClick={onClose}
        >
          <XIcon />
        </Button>
      </div>
      {notice ? (
        <p className="flex items-center gap-2 text-xs text-muted-foreground">
          <span className="min-w-0">{notice}</span>
          {setupState === "openFailed" && canOperateTerminal ? (
            <Button
              size="xs"
              variant="ghost"
              onClick={() => {
                if (readEnvironmentScope(environmentId, AuthTerminalOperateScope)) {
                  setSetupAttempt((value) => value + 1);
                }
              }}
            >
              <T>Retry</T>
            </Button>
          ) : null}
        </p>
      ) : null}
    </div>
  );
}

/**
 * Install for a provider whose CLI is missing: a button that opens the setup terminal with the
 * vendor's command typed in, or the command to copy where this connection cannot run terminals.
 * The caller places the button and the panel below it.
 */
export function ProviderInstallAction({
  environmentId,
  provider,
  children,
}: {
  readonly environmentId: EnvironmentId;
  readonly provider: ServerProvider;
  readonly children: (parts: { control: ReactNode; panel: ReactNode }) => ReactNode;
}) {
  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const canOperateTerminal = useEnvironmentScope(environmentId, AuthTerminalOperateScope);
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });
  const [session, setSession] = useState<ProviderTerminalSession | null>(null);
  const command =
    serverConfig === null
      ? null
      : resolveProviderInstallCommand(provider, serverConfig.environment.platform.os);
  if (serverConfig === null || (command === null && session === null)) {
    return children({ control: null, panel: null });
  }
  const refresh = () =>
    void refreshProviders({ environmentId, input: { instanceId: provider.instanceId } });

  // An open terminal stays put when access is revoked, so its × can still close the shell later.
  if (!canOperateTerminal && session === null) {
    return children({
      control: null,
      panel:
        command === null ? null : (
          <div className="mt-2 grid max-w-xl gap-1.5 pb-2 text-xs">
            <p className="text-muted-foreground">
              <T>Install it on this environment with:</T>
            </p>
            <CommandBlock command={command} />
          </div>
        ),
    });
  }
  return children({
    control:
      command !== null ? (
        <ProviderTerminalAction
          name={resolveProviderInstanceDisplayName(provider)}
          signIn={false}
          disabled={session !== null}
          onClick={() => {
            if (!readEnvironmentScope(environmentId, AuthTerminalOperateScope)) return;
            setSession({
              environmentId,
              driver: provider.driver,
              providerInstanceId: provider.instanceId,
              signIn: false,
              cwd: serverConfig.cwd,
              command,
              keybindings: serverConfig.keybindings,
            });
          }}
        />
      ) : null,
    // The open terminal outlives the install, so its output stays readable after the CLI appears.
    panel:
      session !== null ? (
        <div className="pb-2">
          <ProviderInstallTerminal
            session={session}
            onCommandFinished={refresh}
            onClose={() => {
              setSession(null);
              refresh();
            }}
          />
        </div>
      ) : null,
  });
}

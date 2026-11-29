import { useAtomValue } from "@effect/atom-react";
import type { EnvironmentId, ServerConfig, ServerProvider } from "@t3tools/contracts";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { resolveProviderInstallCommand } from "@t3tools/client-runtime/provider-install-commands";
import { AuthTerminalOperateScope, ThreadId } from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { TerminalIcon } from "lucide-react";
import { T, useGT, Var } from "gt-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { TYPOGRAPHY_ADVANCED_STORAGE_KEY } from "../appearanceFonts";
import { useLocalStorage } from "../hooks/useLocalStorage";
import { randomUUID } from "../lib/utils";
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
  const [terminalId] = useState(() => `provider-setup-${driver}-${randomUUID()}`);
  const threadRef = scopeThreadRef(environmentId, PROVIDER_SETUP_THREAD_ID);
  const [setupAttempt, setSetupAttempt] = useState(0);
  const [setupState, setSetupState] = useState<
    "preparing" | "ready" | "openFailed" | "writeFailed"
  >("preparing");
  const terminalReady = setupState === "ready" || setupState === "writeFailed";
  const commandRunning = useThreadRunningTerminalIds({
    environmentId,
    threadId: PROVIDER_SETUP_THREAD_ID,
  }).includes(terminalId);
  const commandStartedRef = useRef(false);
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

  // StrictMode can finish a cancelled open after replacement setup; it must not close or pre-type into that
  // session.
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens the setup PTY, types the command into it, and closes it on cleanup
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
      if (opened._tag !== "Success") {
        if (activeSetupGenerationRef.current === generation) setSetupState("openFailed");
        return;
      }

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
    command,
    cwd,
    environmentId,
    openTerminal,
    providerInstanceId,
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Retry bumps setupAttempt to open the terminal again.
    setupAttempt,
    terminalId,
    writeTerminal,
  ]);

  return (
    <div
      data-thread-terminal-drawer
      className="mt-4 overflow-hidden rounded-lg border border-border/70 bg-background text-foreground"
    >
      <div className="flex items-center justify-between border-b border-border/60 bg-background/60 px-3 py-1.5">
        <span className="text-2xs font-medium text-muted-foreground">
          {!canOperateTerminal ? (
            gt("This connection cannot control terminals.")
          ) : setupState === "writeFailed" ? (
            <T>
              Run{" "}
              <code className="rounded bg-muted px-1 font-mono">
                <Var>{command}</Var>
              </code>{" "}
              in this terminal.
            </T>
          ) : setupState === "ready" ? (
            gt("Review the command, then press Enter to run it.")
          ) : setupState === "openFailed" ? (
            gt("Could not open the setup terminal.")
          ) : (
            gt("Preparing command...")
          )}
        </span>
        <div className="flex items-center gap-1">
          {setupState === "openFailed" ? (
            <Button
              size="xs"
              variant="ghost"
              disabled={!canOperateTerminal}
              onClick={() => {
                if (readEnvironmentScope(environmentId, AuthTerminalOperateScope)) {
                  setSetupAttempt((value) => value + 1);
                }
              }}
            >
              <T>Retry</T>
            </Button>
          ) : null}
          <Button size="xs" variant="ghost-muted" onClick={onClose}>
            <T>Close</T>
          </Button>
        </div>
      </div>
      <div className="h-64">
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
            autoFocus
            visible
            keybindings={keybindings}
          />
        ) : null}
      </div>
    </div>
  );
}

/**
 * Install for a provider whose CLI is missing: a button that opens the setup terminal with the
 * vendor's command typed in, or the command to copy where this connection cannot run terminals.
 */
export function ProviderInstallAction({
  environmentId,
  provider,
}: {
  readonly environmentId: EnvironmentId;
  readonly provider: ServerProvider;
}) {
  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const canOperateTerminal = useEnvironmentScope(environmentId, AuthTerminalOperateScope);
  const refreshProviders = useAtomCommand(serverEnvironment.refreshProviders, {
    reportFailure: false,
  });
  const [session, setSession] = useState<ProviderTerminalSession | null>(null);
  // A revoked grant ends the session, so a later grant cannot reopen it without a click.
  if (!canOperateTerminal && session !== null) setSession(null);
  const command =
    serverConfig === null
      ? null
      : resolveProviderInstallCommand(provider, serverConfig.environment.platform.os);
  // The open terminal outlives the install, so its output stays readable after the CLI appears.
  if (serverConfig === null || (command === null && session === null)) return null;
  const refresh = () =>
    void refreshProviders({ environmentId, input: { instanceId: provider.instanceId } });

  if (!canOperateTerminal && command !== null) {
    return (
      <div className="grid max-w-xl gap-1.5 pt-1 text-xs">
        <p className="text-muted-foreground">
          <T>Install it on this environment with:</T>
        </p>
        <CommandBlock command={command} />
      </div>
    );
  }
  return (
    <div className="grid gap-2 pt-1">
      {command !== null ? (
        <div>
          <ProviderTerminalAction
            name={provider.displayName?.trim() || provider.driver}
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
        </div>
      ) : null}
      {session !== null ? (
        <ProviderInstallTerminal
          session={session}
          onCommandFinished={refresh}
          onClose={() => {
            setSession(null);
            refresh();
          }}
        />
      ) : null}
    </div>
  );
}

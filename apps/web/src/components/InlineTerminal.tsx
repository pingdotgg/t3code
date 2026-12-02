import { useAtomValue } from "@effect/atom-react";
import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import {
  AuthTerminalOperateScope,
  ThreadId,
  type EnvironmentId,
  type ProviderInstanceId,
  type ServerConfig,
} from "@t3tools/contracts";
import * as Schema from "effect/Schema";
import { T, useGT, Var } from "gt-react";
import { TerminalIcon } from "lucide-react";
import { useEffect, useEffectEvent, useRef, useState } from "react";

import { TYPOGRAPHY_ADVANCED_STORAGE_KEY } from "../appearanceFonts";
import { useLocalStorage } from "../hooks/useLocalStorage";
import { cn, randomUUID } from "../lib/utils";
import { serverEnvironment } from "../state/server";
import { readEnvironmentScope, useEnvironmentScope } from "../state/session";
import { terminalEnvironment } from "../state/terminal";
import { useThreadRunningTerminalIds } from "../state/terminalSessions";
import { useAtomCommand } from "../state/use-atom-command";
import { TerminalViewport } from "./ThreadTerminalDrawer";
import { Button } from "./ui/button";

export const INLINE_TERMINAL_THREAD_ID = ThreadId.make("inline-terminal");
const EMPTY_KEYBINDINGS: ServerConfig["keybindings"] = [];

export function useCanOperateInlineTerminal(
  environmentId: EnvironmentId | null | undefined,
): boolean {
  return useEnvironmentScope(environmentId ?? null, AuthTerminalOperateScope);
}

export interface InlineTerminalProps {
  readonly environmentId: EnvironmentId;
  /** Namespace threadId for the server PTY session. */
  readonly threadId?: ThreadId | undefined;
  /** Prefix used when generating the terminalId. */
  readonly terminalIdPrefix?: string | undefined;
  /** Label shown in the header when no command is pre-typed, and used for accessibility. */
  readonly label?: string | undefined;
  /** Working directory override; defaults to the environment's serverConfig.cwd. */
  readonly cwd?: string | undefined;
  /** Optional provider instance whose configured environment variables are injected into the PTY. */
  readonly providerInstanceId?: ProviderInstanceId | undefined;
  /** Optional command pre-typed into the prompt without pressing Enter. */
  readonly command?: string | null | undefined;
  /** Keybindings override; defaults to the environment's serverConfig.keybindings. */
  readonly keybindings?: ServerConfig["keybindings"] | undefined;
  /** Height class for the terminal viewport container. */
  readonly heightClassName?: string | undefined;
  /** Extra classes on the outer wrapper. */
  readonly className?: string | undefined;
  /** Called when a running command in this shell finishes and returns to the prompt. */
  readonly onCommandFinished?: (() => void) | undefined;
  /** Called when the user closes the terminal or the PTY session exits. */
  readonly onClose: () => void;
}

/**
 * Reusable inline Ghostty PTY terminal backed by the target environment's terminal RPCs.
 * Supports both pre-typed commands (reviewed before pressing Enter) and blank interactive shells.
 */
export function InlineTerminal({
  environmentId,
  threadId = INLINE_TERMINAL_THREAD_ID,
  terminalIdPrefix = "inline",
  label,
  cwd,
  providerInstanceId,
  command,
  keybindings,
  heightClassName = "h-64",
  className,
  onCommandFinished,
  onClose,
}: InlineTerminalProps) {
  const gt = useGT();
  const canOperateTerminal = useEnvironmentScope(environmentId, AuthTerminalOperateScope);
  const serverConfig = useAtomValue(serverEnvironment.configValueAtom(environmentId));
  const effectiveCwd = cwd ?? serverConfig?.cwd;
  const effectiveKeybindings = keybindings ?? serverConfig?.keybindings ?? EMPTY_KEYBINDINGS;
  const trimmedCommand = command?.trim() ? command : null;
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
  const [terminalId] = useState(() => `${terminalIdPrefix}-${randomUUID()}`);
  const threadRef = scopeThreadRef(environmentId, threadId);
  const [setupAttempt, setSetupAttempt] = useState(0);
  const [setupState, setSetupState] = useState<
    "preparing" | "ready" | "openFailed" | "writeFailed"
  >("preparing");
  const terminalReady =
    effectiveCwd !== undefined && (setupState === "ready" || setupState === "writeFailed");
  const commandRunning = useThreadRunningTerminalIds({
    environmentId,
    threadId,
  }).includes(terminalId);
  const commandStartedRef = useRef(false);
  const handleCommandFinished = useEffectEvent(() => {
    onCommandFinished?.();
  });

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the shell stays open after a command exits, so the running-terminal transition is the signal to refresh callers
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
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- opens the inline PTY, optionally types the initial command, and closes it on cleanup
  useEffect(() => {
    if (effectiveCwd === undefined) return;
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
          threadId,
          terminalId,
          cwd: effectiveCwd,
          ...(providerInstanceId !== undefined ? { providerInstanceId } : {}),
        },
      });
      if (opened._tag !== "Success") {
        if (activeSetupGenerationRef.current === generation) setSetupState("openFailed");
        return;
      }

      if (activeSetupGenerationRef.current !== generation) return;
      if (trimmedCommand === null) {
        setSetupState("ready");
        return;
      }

      if (!readEnvironmentScope(environmentId, AuthTerminalOperateScope)) {
        setSetupState("writeFailed");
        return;
      }

      const wrote = await writeTerminal({
        environmentId,
        input: { threadId, terminalId, data: trimmedCommand },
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
          input: { threadId, terminalId, deleteHistory: true },
        });
      });
    };
  }, [
    closeTerminal,
    effectiveCwd,
    environmentId,
    openTerminal,
    providerInstanceId,
    // oxlint-disable-next-line react/exhaustive-effect-dependencies -- Retry bumps setupAttempt to open the terminal again.
    setupAttempt,
    terminalId,
    threadId,
    trimmedCommand,
    writeTerminal,
  ]);

  const terminalLabel = label ?? gt`Terminal`;

  return (
    <div
      data-thread-terminal-drawer
      className={cn(
        "mt-3 overflow-hidden rounded-lg border border-border/70 bg-background text-foreground",
        className,
      )}
    >
      <div className="flex items-center justify-between gap-2 border-b border-border/60 bg-background/60 px-3 py-1.5">
        <span className="flex min-w-0 items-center gap-1.5 text-2xs font-medium text-muted-foreground">
          <TerminalIcon aria-hidden className="size-3 shrink-0" />
          <span className="truncate">
            {!canOperateTerminal ? (
              gt`This connection cannot control terminals.`
            ) : setupState === "writeFailed" && trimmedCommand !== null ? (
              <T>
                Run{" "}
                <code className="rounded bg-muted px-1 font-mono">
                  <Var>{trimmedCommand}</Var>
                </code>{" "}
                in this terminal.
              </T>
            ) : setupState === "ready" ? (
              trimmedCommand !== null ? (
                gt`Review the command, then press Enter to run it.`
              ) : (
                terminalLabel
              )
            ) : setupState === "openFailed" ? (
              gt`Could not open the terminal.`
            ) : trimmedCommand !== null ? (
              gt`Preparing command…`
            ) : (
              gt`Opening terminal…`
            )}
          </span>
        </span>
        <div className="flex shrink-0 items-center gap-1">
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
      <div className={heightClassName}>
        {terminalReady ? (
          <TerminalViewport
            threadRef={threadRef}
            threadId={threadId}
            terminalId={terminalId}
            terminalLabel={terminalLabel}
            cwd={effectiveCwd}
            {...(providerInstanceId !== undefined ? { providerInstanceId } : {})}
            advancedTypography={advancedTypography}
            onSessionExited={onClose}
            autoFocus
            visible
            keybindings={effectiveKeybindings}
          />
        ) : null}
      </div>
    </div>
  );
}

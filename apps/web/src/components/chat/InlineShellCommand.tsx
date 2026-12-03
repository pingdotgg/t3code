import { useAtomMount } from "@effect/atom-react";
import {
  AuthTerminalOperateScope,
  AuthTerminalReadScope,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { useGT } from "gt-react";
import {
  ChevronDownIcon,
  ChevronRightIcon,
  ClipboardIcon,
  ExternalLinkIcon,
  PlayIcon,
  RotateCcwIcon,
  SquareIcon,
  XIcon,
} from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { terminalOutputText } from "@t3tools/client-runtime/state/terminal";
import {
  inlineCommandInput,
  inlineCommandOutputText,
  inlineTerminalId,
} from "../../lib/inlineTerminal";
import { revealThreadTerminal } from "../../lib/revealThreadTerminal";
import { attachedTerminalSessionAtom } from "../../state/terminalSessions";
import { appAtomRegistry } from "../../rpc/atomRegistry";
import { useEnvironmentScope } from "../../state/session";
import { useKnownTerminalSessions } from "../../state/terminalSessions";
import {
  type TerminalLaunchLocation,
  useThreadTerminalActions,
} from "../terminal/useThreadTerminalActions";
import { Button } from "../ui/button";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { useCopyToClipboard } from "../../hooks/useCopyToClipboard";

function InlineCommandOutput({
  threadRef,
  terminalId,
  command,
  cwd,
  worktreePath,
  runtimeEnv,
}: {
  threadRef: ScopedThreadRef;
  terminalId: string;
  command: string;
  cwd: string;
  worktreePath: string | null;
  runtimeEnv: Record<string, string>;
}) {
  const gt = useGT();
  const outputRef = useRef<HTMLPreElement>(null);
  const sessionAtom = attachedTerminalSessionAtom(threadRef.environmentId, {
    threadId: threadRef.threadId,
    terminalId,
    cwd,
    ...(worktreePath !== null ? { worktreePath } : {}),
    env: runtimeEnv,
  });
  useAtomMount(sessionAtom);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- streams terminal output into this selectable DOM surface without rerendering chat for every chunk
  useEffect(() => {
    let frame = 0;
    const update = () => {
      if (frame !== 0) return;
      frame = window.requestAnimationFrame(() => {
        frame = 0;
        const output = outputRef.current;
        if (!output) return;
        const shouldFollow = output.scrollHeight - output.scrollTop - output.clientHeight < 24;
        const raw = terminalOutputText(appAtomRegistry.get(sessionAtom).output);
        output.textContent = inlineCommandOutputText(raw, command, cwd);
        if (shouldFollow) output.scrollTop = output.scrollHeight;
      });
    };
    const unsubscribe = appAtomRegistry.subscribe(sessionAtom, update);
    update();
    return () => {
      unsubscribe();
      if (frame !== 0) window.cancelAnimationFrame(frame);
    };
  }, [command, cwd, sessionAtom]);

  return (
    <pre
      ref={outputRef}
      aria-label={gt`Command output`}
      className="max-h-72 min-h-0 overflow-auto whitespace-pre-wrap break-words font-mono text-xs leading-relaxed text-foreground/90 selection:bg-primary/25"
    />
  );
}

// Shell profile commands can still own stdin after the PTY process reports running.
function waitForShellStartup(sessionAtom: ReturnType<typeof attachedTerminalSessionAtom>) {
  return new Promise<void>((resolve) => {
    let quietTimer = 0;
    let maxWaitTimer = 0;
    let unsubscribe = () => {};
    const finish = () => {
      window.clearTimeout(quietTimer);
      window.clearTimeout(maxWaitTimer);
      unsubscribe();
      resolve();
    };
    const scheduleAfterOutput = () => {
      window.clearTimeout(quietTimer);
      quietTimer = window.setTimeout(finish, 350);
    };
    unsubscribe = appAtomRegistry.subscribe(sessionAtom, scheduleAfterOutput, { immediate: true });
    maxWaitTimer = window.setTimeout(finish, 3000);
  });
}

export function InlineShellCommand({
  command,
  messageId,
  offset,
  threadRef,
  children,
}: {
  command: string;
  messageId: string;
  offset: number;
  threadRef: ScopedThreadRef;
  children: (runButton: ReactNode, terminal: ReactNode) => ReactNode;
}) {
  const gt = useGT();
  const actions = useThreadTerminalActions(threadRef);
  const canOperate = useEnvironmentScope(threadRef.environmentId, AuthTerminalOperateScope);
  const canRead = useEnvironmentScope(threadRef.environmentId, AuthTerminalReadScope);
  const sessions = useKnownTerminalSessions(threadRef);
  const terminalId = inlineTerminalId(messageId, offset, command);
  const summary = sessions?.find((session) => session.target.terminalId === terminalId)?.state
    .summary;
  const [localLocation, setLocalLocation] = useState<TerminalLaunchLocation | null>(null);
  // When the user closes the inline terminal, hide it at once instead of waiting for the server
  // to remove the session from the known-terminals list (which lags). The server close still runs
  // in the background; re-running resets this flag.
  const [locallyClosed, setLocallyClosed] = useState(false);
  const pendingCloseRef = useRef<Promise<void> | undefined>(undefined);
  const location = locallyClosed ? null : (summary ?? (!canRead ? localLocation : null));
  const [launching, setLaunching] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const { copyToClipboard, isCopied } = useCopyToClipboard({ timeout: 1200 });
  const sessionLabel =
    summary?.hasRunningSubprocess && summary.label !== terminalId ? summary.label : gt`Command run`;
  const running = summary?.hasRunningSubprocess === true;
  const completed = summary?.status === "running" && !running && !launching;
  const runStatus = launching
    ? gt`Starting`
    : running
      ? gt`Running`
      : summary?.status === "exited"
        ? `${gt`Exited`} · ${summary.exitCode ?? gt`unknown`}`
        : summary?.status === "error"
          ? gt`Failed`
          : completed
            ? gt`Completed`
            : null;

  const run = async () => {
    if (!actions.canWrite() || launching || running) return;
    setCollapsed(false);
    setError(null);
    setLaunching(true);
    try {
      await pendingCloseRef.current;
      setLocallyClosed(false);
      // Re-run in the existing shell by dropping the rendered history first, so the inline
      // terminal shows only the latest run instead of a growing history of duplicates.
      const reuseSession =
        !locallyClosed &&
        (summary?.status === "running" || (summary === undefined && localLocation !== null));
      if (reuseSession) {
        const cleared = await actions.clearTerminal(terminalId);
        if (cleared?._tag !== "Success") {
          setError(gt`Unable to run command`);
          return;
        }
        const written = await actions.writeToTerminal(
          terminalId,
          inlineCommandInput(command, summary?.shell),
        );
        if (written?._tag !== "Success") setError(gt`Unable to run command`);
      } else {
        const launched = actions.launchTerminal({
          terminalId,
          place: () => undefined,
          size: { cols: 100, rows: 3 },
        });
        if (!launched) {
          setError(gt`Unable to run command`);
          return;
        }
        setLocalLocation(launched.location);
        const opened = await launched.result;
        if (opened._tag === "Success") {
          const sessionAtom = attachedTerminalSessionAtom(threadRef.environmentId, {
            threadId: threadRef.threadId,
            terminalId,
            cwd: launched.location.cwd,
            ...(launched.location.worktreePath !== null
              ? { worktreePath: launched.location.worktreePath }
              : {}),
            env: actions.runtimeEnvFor(launched.location.worktreePath),
          });
          await waitForShellStartup(sessionAtom);
          const written = await actions.writeToTerminal(
            terminalId,
            inlineCommandInput(command, opened.value.shell),
          );
          if (written?._tag !== "Success") setError(gt`Unable to run command`);
        } else {
          setLocalLocation(null);
          setError(gt`Unable to run command`);
        }
      }
    } finally {
      setLaunching(false);
    }
  };

  const close = () => {
    if (!actions.canWrite() || launching) return;
    setLocallyClosed(true);
    pendingCloseRef.current = actions.closeTerminalSession(terminalId);
    setError(null);
    setLocalLocation(null);
  };

  return children(
    location || launching || error ? null : (
      <SharedTooltipTrigger
        label={gt`Run command`}
        render={
          <Button
            type="button"
            variant="ghost-muted"
            size="icon-xs"
            disabled={!canOperate || launching || running}
            aria-label={gt`Run command`}
            onClick={() => void run()}
          />
        }
      >
        <PlayIcon className="size-3" />
      </SharedTooltipTrigger>
    ),
    location || launching || error ? (
      <section
        className="border-t border-border/60 bg-background/35"
        aria-label={gt`Command run`}
        data-command-run="inline"
        data-inline-terminal-id={terminalId}
        data-inline-terminal-starting={launching}
        data-thread-find-ignore=""
      >
        <div className="flex min-h-9 flex-wrap items-center gap-1 px-2 py-1 text-muted-foreground select-none">
          <Button
            type="button"
            variant="ghost-muted"
            size="icon-xs"
            aria-label={collapsed ? gt`Expand output` : gt`Collapse output`}
            aria-expanded={!collapsed}
            onClick={() => setCollapsed(!collapsed)}
          >
            {collapsed ? (
              <ChevronRightIcon className="size-3" />
            ) : (
              <ChevronDownIcon className="size-3" />
            )}
          </Button>
          <span className="min-w-0 flex-1 truncate px-1 text-xs font-medium text-foreground/80">
            {runStatus ?? sessionLabel}
          </span>
          {canOperate && summary?.hasRunningSubprocess ? (
            <SharedTooltipTrigger
              label={gt`Stop command`}
              render={
                <Button
                  type="button"
                  variant="ghost-muted"
                  size="icon-xs"
                  disabled={launching || !location}
                  aria-label={gt`Stop command`}
                  onClick={() => void actions.writeToTerminal(terminalId, "\u0003")}
                />
              }
            >
              <SquareIcon className="size-3" />
            </SharedTooltipTrigger>
          ) : null}
          {canOperate ? (
            !running && !launching ? (
              <SharedTooltipTrigger
                label={gt`Rerun command`}
                render={
                  <Button
                    type="button"
                    variant="ghost-muted"
                    size="icon-xs"
                    aria-label={gt`Rerun command`}
                    onClick={() => void run()}
                  />
                }
              >
                <RotateCcwIcon className="size-3" />
              </SharedTooltipTrigger>
            ) : null
          ) : null}
          <SharedTooltipTrigger
            label={isCopied ? gt`Copied output` : gt`Copy output`}
            render={
              <Button
                type="button"
                variant="ghost-muted"
                size="icon-xs"
                aria-label={isCopied ? gt`Copied output` : gt`Copy output`}
                onClick={() => {
                  if (!location) return;
                  const outputAtom = attachedTerminalSessionAtom(threadRef.environmentId, {
                    threadId: threadRef.threadId,
                    terminalId,
                    cwd: location.cwd,
                    ...(location.worktreePath !== null
                      ? { worktreePath: location.worktreePath }
                      : {}),
                    env: actions.runtimeEnvFor(location.worktreePath),
                  });
                  const raw = terminalOutputText(appAtomRegistry.get(outputAtom).output);
                  copyToClipboard(inlineCommandOutputText(raw, command, location.cwd), undefined);
                }}
              />
            }
          >
            <ClipboardIcon className="size-3" />
          </SharedTooltipTrigger>
          {location ? (
            <SharedTooltipTrigger
              label={gt`Open in terminal`}
              render={
                <Button
                  type="button"
                  variant="ghost-muted"
                  size="icon-xs"
                  aria-label={gt`Open in terminal`}
                  onClick={() => revealThreadTerminal(threadRef, terminalId)}
                />
              }
            >
              <ExternalLinkIcon className="size-3" />
            </SharedTooltipTrigger>
          ) : null}
          {canOperate ? (
            <SharedTooltipTrigger
              label={gt`Dismiss command`}
              render={
                <Button
                  type="button"
                  variant="ghost-muted"
                  size="icon-xs"
                  disabled={launching}
                  aria-label={gt`Dismiss command`}
                  onClick={close}
                />
              }
            >
              <XIcon className="size-3" />
            </SharedTooltipTrigger>
          ) : null}
        </div>
        {error ? (
          <p role="alert" className="px-3 pb-2 text-xs text-destructive">
            {error}
          </p>
        ) : null}
        {location ? (
          <div className={collapsed ? "hidden" : "overflow-hidden px-3 pb-2"}>
            <InlineCommandOutput
              threadRef={threadRef}
              terminalId={terminalId}
              command={command}
              cwd={location.cwd}
              worktreePath={location.worktreePath}
              runtimeEnv={actions.runtimeEnvFor(location.worktreePath)}
            />
          </div>
        ) : null}
      </section>
    ) : null,
  );
}

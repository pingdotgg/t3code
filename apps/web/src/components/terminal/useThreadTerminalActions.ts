import { AuthTerminalOperateScope, AuthTerminalReadScope } from "@t3tools/contracts/auth";
import type { ScopedThreadRef } from "@t3tools/contracts/environment";
import { scopeProjectRef } from "@t3tools/client-runtime/environment";
import { isAtomCommandInterrupted } from "@t3tools/client-runtime/state/runtime";
import { projectScriptCwd, projectScriptRuntimeEnv } from "@t3tools/shared/projectScripts";
import { nextTerminalId } from "@t3tools/shared/terminalLabels";
import { useGT } from "gt-react";
import { useComposerDraftStore } from "../../composerDraftStore";
import { useStableCallback } from "../../hooks/useStableCallback";
import { randomUUID } from "~/lib/utils";
import { selectThreadRightPanelState, useRightPanelStore } from "../../rightPanelStore";
import { useProject, useThreadWorkspace } from "../../state/entities";
import { readEnvironmentScope } from "../../state/session";
import { terminalEnvironment } from "../../state/terminal";
import { useKnownTerminalSessions } from "../../state/terminalSessions";
import { holdTerminalSpawn } from "../../state/terminalSpawnGate.cue";
import { useAtomCommand } from "../../state/use-atom-command";
import { selectThreadTerminalUiState, useTerminalUiStateStore } from "../../terminalUiStateStore";
import { closingTerminalIds, holdTerminalIdWhileClosing } from "./closingTerminals";
import { isLegacyPlainWriteAbort, terminalInputWriter } from "./terminalInputWriter";

// Long enough for a first viewport to load the terminal renderer and measure itself.
const VIEWPORT_GRID_TIMEOUT_MS = 2_000;

/** Where a new terminal starts. Omitted fields fall back to the thread's project and worktree. */
export interface TerminalLaunchLocation {
  readonly cwd: string;
  readonly worktreePath: string | null;
}

/** Allocate terminal ids and launch locations centrally so all surfaces share one view of sessions. */
export function useThreadTerminalActions(threadRef: ScopedThreadRef | null) {
  const gt = useGT();
  const openTerminalCommand = useAtomCommand(terminalEnvironment.open, {
    label: "terminal open",
    failureToast: gt`Terminal didn't start`,
  });
  const writeTerminal = useAtomCommand(terminalEnvironment.write, "terminal write");
  const closeTerminalCommand = useAtomCommand(terminalEnvironment.close, "terminal close");
  const serverWorkspace = useThreadWorkspace(threadRef);
  const draftThread = useComposerDraftStore((store) =>
    threadRef ? store.getDraftThreadByRef(threadRef) : null,
  );
  const projectRef =
    threadRef && serverWorkspace
      ? scopeProjectRef(threadRef.environmentId, serverWorkspace.projectId)
      : draftThread
        ? scopeProjectRef(draftThread.environmentId, draftThread.projectId)
        : null;
  const project = useProject(projectRef);
  const threadWorktreePath = serverWorkspace?.worktreePath ?? draftThread?.worktreePath ?? null;
  const knownSessions = useKnownTerminalSessions({
    environmentId: threadRef?.environmentId ?? null,
    threadId: threadRef?.threadId ?? null,
  });
  const drawerTerminalIds = useTerminalUiStateStore(
    (state) => selectThreadTerminalUiState(state.terminalUiStateByThreadKey, threadRef).terminalIds,
  );
  const panelSurfaces = useRightPanelStore(
    (state) => selectThreadRightPanelState(state.byThreadKey, threadRef).surfaces,
  );

  const canWrite = () =>
    threadRef !== null && readEnvironmentScope(threadRef.environmentId, AuthTerminalOperateScope);

  // Server lists lag and colliding ids share a PTY; without read access, suffix ids to avoid unseen sessions.
  const allocateTerminalId = () => {
    const ids = new Set([
      ...(knownSessions ?? []).map((session) => session.target.terminalId),
      ...drawerTerminalIds,
      ...panelSurfaces.flatMap((surface) =>
        surface.kind === "terminal" ? surface.terminalIds : [],
      ),
      ...(threadRef ? closingTerminalIds(threadRef) : []),
    ]);
    const canReuse =
      knownSessions !== null &&
      threadRef !== null &&
      readEnvironmentScope(threadRef.environmentId, AuthTerminalReadScope);
    return nextTerminalId([...ids], canReuse ? undefined : randomUUID());
  };

  const defaultLaunchLocation = (): TerminalLaunchLocation | null =>
    project
      ? {
          cwd: projectScriptCwd({
            project: { cwd: project.workspaceRoot },
            worktreePath: threadWorktreePath,
          }),
          worktreePath: threadWorktreePath,
        }
      : null;

  /** place mounts the destination before the server open resolves. */
  const launchTerminal = (input: {
    readonly place: (terminalId: string) => void;
    readonly terminalId?: string;
    readonly location?: TerminalLaunchLocation | null;
    readonly extraEnv?: Record<string, string>;
    readonly stopOnSettle?: boolean;
    readonly size?: { readonly cols: number; readonly rows: number };
  }) => {
    if (!threadRef || !canWrite() || !project) return null;
    const location = input.location ?? defaultLaunchLocation();
    if (!location) return null;
    const terminalId = input.terminalId ?? allocateTerminalId();
    const { environmentId, threadId } = threadRef;
    // A new shell starts at the grid of the viewport `place` mounts, so its first prompt is not
    // redrawn after a resize. A reused id may already be attached, so it opens at once.
    const spawn =
      input.terminalId === undefined && input.size === undefined
        ? holdTerminalSpawn(environmentId, { threadId, terminalId }, VIEWPORT_GRID_TIMEOUT_MS)
        : null;
    input.place(terminalId);
    const open = async () => {
      const size = input.size ?? (await spawn?.grid) ?? undefined;
      return openTerminalCommand({
        environmentId,
        input: {
          threadId,
          terminalId,
          cwd: location.cwd,
          ...(location.worktreePath !== null ? { worktreePath: location.worktreePath } : {}),
          env: projectScriptRuntimeEnv({
            project: { cwd: project.workspaceRoot },
            worktreePath: location.worktreePath,
            ...(input.extraEnv ? { extraEnv: input.extraEnv } : {}),
          }),
          ...size,
          ...(input.stopOnSettle !== undefined ? { stopOnSettle: input.stopOnSettle } : {}),
        },
      });
    };
    const result = open().finally(() => spawn?.release());
    return { terminalId, result };
  };

  /** Ends a session and deletes its history. A failed close falls back to typing `exit`. */
  const closeTerminalSession = (terminalId: string, target = threadRef) => {
    if (!target || !readEnvironmentScope(target.environmentId, AuthTerminalOperateScope)) return;
    const environmentId = target.environmentId;
    const threadId = target.threadId;
    void holdTerminalIdWhileClosing(target, terminalId, async () => {
      const closeResult = await closeTerminalCommand({
        environmentId,
        input: { threadId, terminalId, deleteHistory: true },
      });
      if (
        closeResult._tag === "Failure" &&
        !isAtomCommandInterrupted(closeResult) &&
        readEnvironmentScope(environmentId, AuthTerminalOperateScope)
      ) {
        await writeTerminal({ environmentId, input: { threadId, terminalId, data: "exit\n" } });
      }
    });
  };

  /** Splits input longer than one `terminal.write`, queued behind input typed into the drawer. */
  const writeToTerminal = async (terminalId: string, data: string, onBlocked: () => void) => {
    if (!threadRef || !canWrite()) return null;
    const { environmentId, threadId } = threadRef;
    const results: Array<Awaited<ReturnType<typeof writeTerminal>>> = [];
    await terminalInputWriter(JSON.stringify([environmentId, threadId, terminalId]))(
      data,
      async (chunk, framing) => {
        const result = await writeTerminal({
          environmentId,
          input: { threadId, terminalId, data: chunk, ...framing },
        });
        if (framing?.plainWrite === "abort" && isLegacyPlainWriteAbort(result)) return true;
        const phase = framing?.plainWrite ?? framing?.bracketedPaste;
        if (phase === undefined || phase === "end" || result._tag === "Failure") {
          results.push(result);
        }
        return result._tag === "Success";
      },
      undefined,
      () => {
        if (results.length === 0) onBlocked();
      },
    );
    return results[0] ?? null;
  };

  return {
    canWrite: useStableCallback(canWrite),
    allocateTerminalId: useStableCallback(allocateTerminalId),
    launchTerminal: useStableCallback(launchTerminal),
    closeTerminalSession: useStableCallback(closeTerminalSession),
    writeToTerminal: useStableCallback(writeToTerminal),
  };
}

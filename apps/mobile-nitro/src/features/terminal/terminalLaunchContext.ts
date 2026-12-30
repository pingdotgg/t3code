import { claimProjectScriptLaunch } from "@t3tools/client-runtime/state/project-script-launch";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { useState } from "react";

interface TerminalLocationLike {
  readonly cwd: string;
  readonly worktreePath: string | null;
}

interface PendingTerminalLaunchTarget {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly terminalId: string;
}

export interface PendingTerminalLaunch {
  readonly cwd: string;
  readonly worktreePath: string | null;
  readonly env?: Record<string, string>;
  readonly initialInput?: string;
  /** Ends the launch's claim on its project script once the initial input is finished with. */
  readonly onInitialInputDone?: () => void;
  readonly stopOnSettle?: boolean;
}

const pendingTerminalLaunches = new Map<string, PendingTerminalLaunch>();

function pendingTerminalLaunchKey(input: PendingTerminalLaunchTarget): string {
  return `${input.environmentId}:${input.threadId}:${input.terminalId}`;
}

export function stagePendingTerminalLaunch(input: {
  readonly target: PendingTerminalLaunchTarget;
  readonly launch: PendingTerminalLaunch;
}) {
  pendingTerminalLaunches.set(pendingTerminalLaunchKey(input.target), {
    cwd: input.launch.cwd,
    worktreePath: input.launch.worktreePath,
    env: input.launch.env ? { ...input.launch.env } : undefined,
    initialInput: input.launch.initialInput,
    onInitialInputDone: input.launch.onInitialInputDone,
    stopOnSettle: input.launch.stopOnSettle,
  });
}

/**
 * Claims a project script's launch in a thread, or returns null while the same script is still
 * launching there. Pass the release to the staged launch as `onInitialInputDone`.
 */
export function claimStagedProjectScriptLaunch(
  launch: Parameters<typeof claimProjectScriptLaunch>[0],
) {
  // A terminal screen takes its launch as it mounts, before another request can be made. One
  // still staged was never opened, so it must not keep its script from running again.
  for (const staged of pendingTerminalLaunches.values()) staged.onInitialInputDone?.();
  return claimProjectScriptLaunch(launch);
}

export function takePendingTerminalLaunch(
  target: PendingTerminalLaunchTarget,
): PendingTerminalLaunch | null {
  const key = pendingTerminalLaunchKey(target);
  const launch = pendingTerminalLaunches.get(key) ?? null;
  if (launch) {
    pendingTerminalLaunches.delete(key);
  }

  return launch;
}

export function resolvePreferredThreadWorktreePath(input: {
  readonly threadShellWorktreePath: string | null;
  readonly threadDetailWorktreePath: string | null;
}): string | null {
  return input.threadDetailWorktreePath ?? input.threadShellWorktreePath ?? null;
}

export function resolveTerminalOpenLocation(input: {
  readonly terminalLocation: TerminalLocationLike | null;
  readonly activeSessionLocation: TerminalLocationLike | null;
  readonly workspaceRoot: string;
  readonly threadShellWorktreePath: string | null;
  readonly threadDetailWorktreePath: string | null;
}): {
  readonly cwd: string;
  readonly worktreePath: string | null;
} {
  const sessionLocation = input.terminalLocation ?? input.activeSessionLocation;

  // Keep cwd paired with its identity; null identifies the project checkout.
  if (sessionLocation !== null) {
    return { cwd: sessionLocation.cwd, worktreePath: sessionLocation.worktreePath };
  }
  const preferredThreadWorktreePath = resolvePreferredThreadWorktreePath({
    threadShellWorktreePath: input.threadShellWorktreePath,
    threadDetailWorktreePath: input.threadDetailWorktreePath,
  });
  return {
    cwd: preferredThreadWorktreePath ?? input.workspaceRoot,
    worktreePath: preferredThreadWorktreePath,
  };
}

/** The first location resolved for a terminal target stays fixed for that target. */
export function useInitialTerminalLaunchLocation(input: {
  readonly targetKey: string;
  readonly pendingLaunch: PendingTerminalLaunch | null;
  readonly isAuthenticated: boolean;
  readonly canRead: boolean;
  readonly canOperate: boolean;
  readonly hasLoadedSessions: boolean;
  readonly location: Parameters<typeof resolveTerminalOpenLocation>[0] | null;
}) {
  let candidate: TerminalLocationLike | null = null;
  if (input.location !== null && input.isAuthenticated && (input.canRead || input.canOperate)) {
    if (input.pendingLaunch !== null) {
      candidate = {
        cwd: input.pendingLaunch.cwd,
        worktreePath: input.pendingLaunch.worktreePath,
      };
    } else if (!input.canRead || input.hasLoadedSessions) {
      // Metadata must establish whether this target has a location before we retain a fallback.
      candidate = resolveTerminalOpenLocation(input.location);
    }
  }
  const [entry, setEntry] = useState(() => ({ key: input.targetKey, location: candidate }));
  if (entry.key !== input.targetKey || (entry.location === null && candidate !== null)) {
    setEntry({ key: input.targetKey, location: candidate });
    return candidate;
  }
  return entry.location;
}

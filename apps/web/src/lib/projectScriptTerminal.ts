import type { EnvironmentId, ThreadId } from "@t3tools/contracts";

/**
 * Terminals whose shell input, since this client last ran a project action in them, came only
 * from project actions. Anything typed at the idle prompt may have changed the shell's directory
 * or left text on the prompt line, and neither is visible to the client, so such a terminal (and
 * any terminal this client did not run an action in) is never reused for one.
 */
const projectScriptReadyTerminalKeys = new Set<string>();

interface ProjectScriptTerminalTarget {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly terminalId: string;
}

const terminalKey = (target: ProjectScriptTerminalTarget) =>
  JSON.stringify([target.environmentId, target.threadId, target.terminalId]);

export function markProjectScriptTerminalReady(target: ProjectScriptTerminalTarget): void {
  projectScriptReadyTerminalKeys.add(terminalKey(target));
}

/** Input to a running command (answers, Ctrl+C) does not reach the shell's prompt. */
export function noteTerminalUserInput(
  target: ProjectScriptTerminalTarget,
  hasRunningSubprocess: boolean,
): void {
  if (!hasRunningSubprocess) projectScriptReadyTerminalKeys.delete(terminalKey(target));
}

export function isProjectScriptTerminalReady(target: ProjectScriptTerminalTarget): boolean {
  return projectScriptReadyTerminalKeys.has(terminalKey(target));
}

/**
 * Project actions reuse only an idle, ready drawer terminal (the active one first). Right-panel
 * ids are excluded even when drawer state lists them: reusing one renders a single PTY in both
 * surfaces, and closing the drawer copy kills the panel shell.
 */
export function findReusableProjectScriptTerminal(input: {
  readonly drawerTerminalIds: ReadonlyArray<string>;
  readonly activeTerminalId: string;
  readonly panelTerminalIds: ReadonlySet<string>;
  readonly runningTerminalIds: ReadonlyArray<string>;
  /** A pending close would end the script's shell once the reopen runs. */
  readonly closingTerminalIds: ReadonlyArray<string>;
  readonly isReady: (terminalId: string) => boolean;
}): string | null {
  const idleDrawerTerminalIds = input.drawerTerminalIds.filter(
    (terminalId) =>
      !input.panelTerminalIds.has(terminalId) &&
      !input.runningTerminalIds.includes(terminalId) &&
      !input.closingTerminalIds.includes(terminalId) &&
      input.isReady(terminalId),
  );
  if (idleDrawerTerminalIds.includes(input.activeTerminalId)) return input.activeTerminalId;
  return idleDrawerTerminalIds[0] ?? null;
}

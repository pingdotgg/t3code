import { terminalNumber } from "@t3tools/shared/terminalLabels";

/**
 * Project actions reuse only an idle drawer terminal (the active one first). Right-panel ids are
 * excluded: one PTY would render in both surfaces. Setup and settle script shells are excluded:
 * their environment differs, so reopening one restarts it and clears the script's output. A shell
 * someone typed into is excluded: its prompt may hold text, or its cwd may have moved.
 */
export function findReusableProjectScriptTerminal(input: {
  readonly drawerTerminalIds: ReadonlyArray<string>;
  readonly activeTerminalId: string;
  readonly panelTerminalIds: ReadonlySet<string>;
  readonly runningTerminalIds: ReadonlyArray<string>;
  /** A pending close would end the script's shell once the reopen runs. */
  readonly closingTerminalIds: ReadonlyArray<string>;
  readonly userInputTerminalIds: ReadonlyArray<string>;
}): string | null {
  const idleDrawerTerminalIds = input.drawerTerminalIds.filter(
    (terminalId) =>
      terminalNumber(terminalId) !== undefined &&
      !input.panelTerminalIds.has(terminalId) &&
      !input.runningTerminalIds.includes(terminalId) &&
      !input.closingTerminalIds.includes(terminalId) &&
      !input.userInputTerminalIds.includes(terminalId),
  );
  if (idleDrawerTerminalIds.includes(input.activeTerminalId)) return input.activeTerminalId;
  return idleDrawerTerminalIds[0] ?? null;
}

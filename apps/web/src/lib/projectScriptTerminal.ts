import { terminalNumber } from "@t3tools/shared/terminalLabels";

/**
 * Idle drawer terminals a project action may try, active first; the server refuses a typed-into
 * or moved shell. Right-panel ids would render one PTY twice. Setup and settle script shells
 * have another environment, so reopening one restarts it and clears the script's output.
 */
export function reusableProjectScriptTerminals(input: {
  readonly drawerTerminalIds: ReadonlyArray<string>;
  readonly activeTerminalId: string;
  readonly panelTerminalIds: ReadonlySet<string>;
  readonly runningTerminalIds: ReadonlyArray<string>;
  /** A pending close would end the script's shell once the reopen runs. */
  readonly closingTerminalIds: ReadonlyArray<string>;
}): ReadonlyArray<string> {
  const idleDrawerTerminalIds = input.drawerTerminalIds.filter(
    (terminalId) =>
      terminalNumber(terminalId) !== undefined &&
      !input.panelTerminalIds.has(terminalId) &&
      !input.runningTerminalIds.includes(terminalId) &&
      !input.closingTerminalIds.includes(terminalId),
  );
  if (!idleDrawerTerminalIds.includes(input.activeTerminalId)) return idleDrawerTerminalIds;
  return [
    input.activeTerminalId,
    ...idleDrawerTerminalIds.filter((terminalId) => terminalId !== input.activeTerminalId),
  ];
}

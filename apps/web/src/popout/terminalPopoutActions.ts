import {
  AuthTerminalOperateScope,
  AuthTerminalReadScope,
  type EnvironmentId,
  type ScopedThreadRef,
} from "@t3tools/contracts";

import { closingTerminalIds } from "~/components/terminal/closingTerminals";
import type { useThreadTerminalActions } from "~/components/terminal/useThreadTerminalActions";
import { focusActiveDrawerTerminal } from "~/lib/terminalFocus";
import { readEnvironmentScope } from "~/state/session";
import { useTerminalUiStateStore } from "~/terminalUiStateStore";

import { selectPopoutWindowEntry, usePopoutStore } from "./popoutStore";
import { dockBackPopoutWindow, openPopoutWindow } from "./popoutWindows";

export function ensureInitialDrawerTerminal(input: {
  readonly activeThreadRef: ScopedThreadRef | null;
  readonly environmentId: EnvironmentId;
  readonly terminalIds: ReadonlyArray<string>;
  readonly runningTerminalIds: ReadonlyArray<string>;
  readonly serverOrderedTerminalIds: ReadonlyArray<string>;
  readonly panelTerminalIds: ReadonlySet<string>;
  readonly terminalActions: ReturnType<typeof useThreadTerminalActions>;
}): boolean {
  const {
    activeThreadRef,
    environmentId,
    terminalIds,
    runningTerminalIds,
    serverOrderedTerminalIds,
    panelTerminalIds,
    terminalActions,
  } = input;
  if (
    !activeThreadRef ||
    !readEnvironmentScope(environmentId, AuthTerminalOperateScope) ||
    terminalIds.length > 0
  ) {
    return false;
  }
  const storeEnsureTerminal = useTerminalUiStateStore.getState().ensureTerminal;
  const closingIds = new Set(closingTerminalIds(activeThreadRef));
  const isReusable = (id: string) => !panelTerminalIds.has(id) && !closingIds.has(id);
  const existingId =
    runningTerminalIds.find(isReusable) ?? serverOrderedTerminalIds.find(isReusable);
  if (existingId !== undefined) {
    storeEnsureTerminal(activeThreadRef, existingId, { open: true, active: true });
    focusActiveDrawerTerminal(activeThreadRef);
    return true;
  }
  void terminalActions.launchTerminal({
    place: (terminalId) => storeEnsureTerminal(activeThreadRef, terminalId, { open: true }),
  })?.result;
  focusActiveDrawerTerminal(activeThreadRef);
  return true;
}

export function toggleDrawerTerminalPopout(
  input: Parameters<typeof ensureInitialDrawerTerminal>[0] & {
    readonly hasActiveProject: boolean;
  },
): false | void {
  if (!input.activeThreadRef || !input.hasActiveProject) return false;
  if (selectPopoutWindowEntry(usePopoutStore.getState(), "terminal-drawer").open) {
    dockBackPopoutWindow("terminal-drawer");
    return;
  }
  const canRead = readEnvironmentScope(input.environmentId, AuthTerminalReadScope);
  const canWrite = readEnvironmentScope(input.environmentId, AuthTerminalOperateScope);
  if (!canRead && !canWrite) return false;
  ensureInitialDrawerTerminal(input);
  openPopoutWindow("terminal-drawer", input.activeThreadRef);
}

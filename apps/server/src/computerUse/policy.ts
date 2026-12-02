import {
  isComputerUseDenylisted,
  isComputerUseSecureElement,
  type ComputerUseCaller,
  type ComputerUseElementSummary,
  type ComputerUseTargetWindow,
} from "@t3tools/contracts";

export const isDenylisted = isComputerUseDenylisted;
const isSecureElement = isComputerUseSecureElement;

export const sameWindow = (a: ComputerUseTargetWindow, b: ComputerUseTargetWindow) =>
  a.pid === b.pid &&
  a.processStartTimeMs === b.processStartTimeMs &&
  a.bundleId === b.bundleId &&
  a.windowId === b.windowId;

export const sameCaller = (a: ComputerUseCaller, b: ComputerUseCaller) =>
  a.sessionId === b.sessionId && a.kind === b.kind;

export function redactElement(element: ComputerUseElementSummary, refId: string) {
  if (isSecureElement(element)) return undefined;
  const { role, subrole, label, enabled, focused, actionNames, editable } = element;
  return {
    refId,
    role,
    ...(subrole !== undefined ? { subrole } : {}),
    ...(label !== undefined ? { label } : {}),
    enabled,
    ...(focused !== undefined ? { focused } : {}),
    actionNames,
    editable,
  };
}

export const canClick = (element: ComputerUseElementSummary) =>
  !isSecureElement(element) &&
  element.enabled &&
  element.role === "AXButton" &&
  element.actionNames.includes("AXPress");

export const canEnterText = (element: ComputerUseElementSummary) =>
  !isSecureElement(element) &&
  element.enabled &&
  element.editable &&
  (element.role === "AXTextField" || element.role === "AXTextArea");

export function copyTarget({
  pid,
  processStartTimeMs,
  bundleId,
  appName,
  windowId,
  title,
}: ComputerUseTargetWindow): ComputerUseTargetWindow {
  return { pid, processStartTimeMs, bundleId, appName, windowId, title };
}

export function copyCaller({ sessionId, kind, label, threadId, clientName }: ComputerUseCaller) {
  return {
    sessionId,
    kind,
    label,
    ...(threadId !== undefined ? { threadId } : {}),
    ...(clientName !== undefined ? { clientName } : {}),
  };
}

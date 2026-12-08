export type FilePanelCommand = "new-file" | "new-folder" | "delete" | "open-terminal";

type FilePanelCommandListener = (command: FilePanelCommand) => void;

const listeners = new Map<string, Set<FilePanelCommandListener>>();

/** The palette acts on the mounted Files panel, whose selection is component-local. */
export function dispatchFilePanelCommand(panelKey: string, command: FilePanelCommand): void {
  for (const listener of listeners.get(panelKey) ?? []) listener(command);
}

export function subscribeFilePanelCommands(
  panelKey: string,
  listener: FilePanelCommandListener,
): () => void {
  const existing = listeners.get(panelKey);
  if (existing) existing.add(listener);
  else listeners.set(panelKey, new Set([listener]));
  return () => {
    const current = listeners.get(panelKey);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) listeners.delete(panelKey);
  };
}

/** The palette hides actions that would silently target no panel. */
export function hasFilePanelCommandListener(panelKey: string): boolean {
  return (listeners.get(panelKey)?.size ?? 0) > 0;
}

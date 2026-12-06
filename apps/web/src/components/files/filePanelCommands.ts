export type FilePanelCommand = "new-file" | "new-folder" | "delete" | "open-terminal";

type FilePanelCommandListener = (panelKey: string, command: FilePanelCommand) => void;

const listeners = new Set<FilePanelCommandListener>();

/** The palette acts on the mounted Files panel, whose selection is component-local. */
export function dispatchFilePanelCommand(panelKey: string, command: FilePanelCommand): void {
  for (const listener of listeners) listener(panelKey, command);
}

export function subscribeFilePanelCommands(listener: FilePanelCommandListener): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

/** Electron rejects a failed IPC call with "Error invoking remote method '…': Tag: text". */
export const ipcErrorMessage = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)).replace(
    /^Error invoking remote method '[^']*':\s*(\w+Error:\s*)?/u,
    "",
  );

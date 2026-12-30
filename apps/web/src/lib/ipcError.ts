/** Electron rejects a failed IPC call with "Error invoking remote method '…': Tag: text". */
export const withoutIpcErrorPrefix = (message: string) =>
  message.replace(/^Error invoking remote method '[^']*':\s*(\w+Error:\s*)?/u, "");

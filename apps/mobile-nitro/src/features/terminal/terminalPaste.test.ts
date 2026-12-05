import { describe, expect, it } from "vite-plus/test";

import { TERMINAL_WRITE_MAX_LENGTH, type TerminalWriteInput } from "@t3tools/contracts";

import { resolveModifiedTerminalInput } from "./terminalInput.ts";
import { createTerminalPasteSession } from "./terminalPaste.ts";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

describe("terminal paste session", () => {
  it("lets Ctrl+C cancel a split clipboard paste held at a startup prompt", async () => {
    const session = createTerminalPasteSession();
    session.reset(true);
    const firstChunk = deferred<boolean>();
    const started = deferred<void>();
    const writes: Array<[string, TerminalWriteInput["plainWrite"]]> = [];
    const send = async (data: string, phase?: TerminalWriteInput["plainWrite"]) => {
      writes.push([data, phase]);
      if (writes.length > 1) return true;
      started.resolve();
      return firstChunk.promise;
    };
    const pasted = session.paste({
      readText: async () => "x".repeat(TERMINAL_WRITE_MAX_LENGTH) + "tail\n",
      write: send,
      onReadError: (cause) => {
        throw cause;
      },
    });
    await started.promise;
    const control = resolveModifiedTerminalInput({
      data: "c",
      modifier: "ctrl",
      hostPlatform: "linux",
    });
    if (control.kind !== "write") throw new Error("Ctrl+C must be terminal input");
    const interrupt = session.write(control.data, send);

    try {
      expect(writes.slice(1)).toEqual([["\x03", undefined]]);
    } finally {
      firstChunk.resolve(true);
      await Promise.all([pasted, interrupt]);
    }
    expect(writes.slice(2)).toEqual([["", "abort"]]);
  });
});

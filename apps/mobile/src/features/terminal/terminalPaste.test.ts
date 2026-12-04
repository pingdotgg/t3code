import { describe, expect, it } from "vite-plus/test";

import { TERMINAL_WRITE_MAX_LENGTH, type TerminalWriteInput } from "@t3tools/contracts";
import { createTerminalPasteSession } from "./terminalPaste";

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

describe("terminal paste session", () => {
  it.each(["restart", "Ctrl+C"])("drops a clipboard read after %s", async (action) => {
    const session = createTerminalPasteSession();
    session.reset(true);
    const clipboardRead = deferred<string>();
    const writes: string[] = [];

    const write = async (data: string) => {
      writes.push(data);
      return true;
    };
    const paste = session.paste({
      readText: () => clipboardRead.promise,
      write,
      onReadError: () => undefined,
    });

    if (action === "restart") session.reset(true);
    else await session.write("\x03", write);
    clipboardRead.resolve("stale");
    await paste;

    expect(writes).toEqual(action === "restart" ? [] : ["\x03"]);
  });

  it("reports a liveness change after capture, including a restart in place", () => {
    const session = createTerminalPasteSession();
    session.reset(true);
    const isSameShell = session.liveness();
    expect(isSameShell()).toBe(true);
    session.reset(true);
    expect(isSameShell()).toBe(false);
  });

  it("never overlaps writes from rapid paste requests", async () => {
    const session = createTerminalPasteSession();
    session.reset(true);

    const firstWrite = deferred<boolean>();
    const firstWriteStarted = deferred<void>();
    const writes: string[] = [];
    const phases: Array<TerminalWriteInput["plainWrite"]> = [];
    let activeWrites = 0;
    let maximumActiveWrites = 0;
    const write = async (data: string, phase?: TerminalWriteInput["plainWrite"]) => {
      phases.push(phase);
      writes.push(data);
      activeWrites += 1;
      maximumActiveWrites = Math.max(maximumActiveWrites, activeWrites);
      if (writes.length === 1) {
        firstWriteStarted.resolve();
        await firstWrite.promise;
      }
      activeWrites -= 1;
      return true;
    };

    const olderPaste = session.paste({
      readText: async () => "a".repeat(TERMINAL_WRITE_MAX_LENGTH + 1),
      write,
      onReadError: () => undefined,
    });
    await firstWriteStarted.promise;

    const newerPaste = session.paste({
      readText: async () => "newer",
      write,
      onReadError: () => undefined,
    });
    await Promise.resolve();

    expect(writes.map((chunk) => chunk.length)).toEqual([TERMINAL_WRITE_MAX_LENGTH]);
    expect(maximumActiveWrites).toBe(1);

    firstWrite.resolve(true);
    await Promise.all([olderPaste, newerPaste]);

    expect(writes.map((chunk) => chunk.length)).toEqual([TERMINAL_WRITE_MAX_LENGTH, 0, 5]);
    expect(writes[2]).toBe("newer");
    expect(phases).toEqual(["start", "abort", undefined]);
    expect(maximumActiveWrites).toBe(1);
  });
  it("keeps a keystroke behind a queued split write", async () => {
    const session = createTerminalPasteSession();
    session.reset(true);
    const firstChunk = deferred<boolean>();
    const started = deferred<void>();
    const writes: string[] = [];
    const send = async (data: string) => {
      writes.push(data);
      if (writes.length === 1) {
        started.resolve();
        return firstChunk.promise;
      }
      return true;
    };
    const a = "a".repeat(TERMINAL_WRITE_MAX_LENGTH);
    const b = "b".repeat(TERMINAL_WRITE_MAX_LENGTH);
    const first = session.write(a + "1", send);
    await started.promise;
    const second = session.write(b + "2", send);
    const key = session.write("k", send);
    expect(writes).toEqual([a]);

    firstChunk.resolve(true);
    await Promise.all([first, second, key]);
    expect(writes).toEqual([a, "1", b, "2", "k"]);
  });

  it.each(["\x03", "\x04"])(
    "sends %j past a held split write and drops the input queued before it",
    async (control) => {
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
      const large = "a".repeat(TERMINAL_WRITE_MAX_LENGTH + 1);
      const pasted = session.write(large, send);
      await started.promise;
      const typed = session.write("rm -rf build", send);
      const interrupt = session.write(control, send);
      expect(writes.map(([data]) => data)).toEqual([large.slice(0, -1), control]);

      await interrupt;
      const fresh = session.write("fresh", send);
      firstChunk.resolve(true);
      await Promise.all([pasted, typed, fresh]);
      expect(writes.slice(2)).toEqual([
        ["", "abort"],
        ["fresh", undefined],
      ]);
    },
  );

  it("sends a keystroke typed before the first attach snapshot", async () => {
    const session = createTerminalPasteSession();
    const writes: string[] = [];
    await session.write("k", async (data) => {
      writes.push(data);
      return true;
    });
    expect(writes).toEqual(["k"]);
  });
});

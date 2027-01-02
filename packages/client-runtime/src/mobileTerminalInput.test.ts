import { describe, expect, it } from "vite-plus/test";

import { TERMINAL_WRITE_MAX_LENGTH, type TerminalWriteInput } from "@t3tools/contracts/terminal";
import {
  createTerminalPasteSession,
  encodeTerminalPaste,
  resolveModifiedTerminalInput,
} from "./mobileTerminalInput.ts";

const byte = (code: number) => String.fromCharCode(code);
const ESC = byte(0x1b);
const CTRL_V = byte(0x16);

describe("resolveModifiedTerminalInput", () => {
  it.each([
    [" ", "\u0000"],
    ["@", "\u0000"],
    ["/", "\u001f"],
    ["6", "\u001e"],
    ["25\r", "25\r"],
  ])("sends ctrl+%j as %j", (data, expected) => {
    expect(resolveModifiedTerminalInput({ data, modifier: "ctrl", hostPlatform: "linux" })).toEqual(
      { kind: "write", data: expected },
    );
  });

  it.each(["A"])("encodes ctrl+arrow %s with the cursor modifier", (arrow) => {
    expect(
      resolveModifiedTerminalInput({
        data: `${ESC}[${arrow}`,
        modifier: "ctrl",
        hostPlatform: "linux",
      }),
    ).toEqual({ kind: "write", data: `${ESC}[1;5${arrow}` });
  });

  it.each(["A"])("encodes meta+arrow %s with the cursor modifier", (arrow) => {
    expect(
      resolveModifiedTerminalInput({
        data: `${ESC}[${arrow}`,
        modifier: "meta",
        hostPlatform: "linux",
      }),
    ).toEqual({ kind: "write", data: `${ESC}[1;3${arrow}` });
  });

  it.each(["a"])("preserves non-arrow modifier handling for %j", (data) => {
    expect(resolveModifiedTerminalInput({ data, modifier: "meta", hostPlatform: "linux" })).toEqual(
      {
        kind: "write",
        data: `${ESC}${data}`,
      },
    );
  });

  it("pastes on cmd+v and forwards raw ctrl+v on mac hosts", () => {
    expect(
      resolveModifiedTerminalInput({ data: "v", modifier: "meta", hostPlatform: "mac" }),
    ).toEqual({ kind: "paste" });
    expect(
      resolveModifiedTerminalInput({ data: "v", modifier: "ctrl", hostPlatform: "mac" }),
    ).toEqual({ kind: "write", data: CTRL_V });
  });
});

describe("encodeTerminalPaste", () => {
  it("turns LF and CRLF line breaks into a single carriage return each", () => {
    expect(encodeTerminalPaste("one\ntwo\r\nthree\n")).toBe("one\rtwo\rthree\r");
  });

  it("never lets a bracketed-paste end marker reach the shell", () => {
    expect(encodeTerminalPaste(`safe${ESC}[201~; rm -rf /\n`)).toBe("safe [201~; rm -rf /\r");
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((resolvePromise) => {
    resolve = resolvePromise;
  });
  return { promise, resolve };
}

describe("terminal paste session", () => {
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

  // The server refuses a split reply, and a reply is not the user's Ctrl+C.
  it("marks each piece of a reply and leaves queued input alone", async () => {
    const session = createTerminalPasteSession();
    session.reset(true);
    const firstChunk = deferred<boolean>();
    const started = deferred<void>();
    const writes: Array<[string, TerminalWriteInput["plainWrite"], boolean | undefined]> = [];
    const send = async (
      data: string,
      phase?: TerminalWriteInput["plainWrite"],
      reply?: boolean,
    ) => {
      writes.push([data, phase, reply]);
      if (writes.length > 1) return true;
      started.resolve();
      return firstChunk.promise;
    };
    const large = "a".repeat(TERMINAL_WRITE_MAX_LENGTH + 1);
    const pasted = session.write(large, send);
    await started.promise;
    const answer = `${"r".repeat(TERMINAL_WRITE_MAX_LENGTH)}\x03`;
    const replied = session.write(answer, send, true);
    firstChunk.resolve(true);
    await Promise.all([pasted, replied]);

    expect(writes).toEqual([
      [large.slice(0, -1), "start", false],
      ["a", "end", false],
      [answer.slice(0, -1), undefined, true],
      ["\x03", undefined, true],
    ]);
  });

  it.each(["\x03"])(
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

  it("drops a paste whose clipboard read is still pending after Ctrl+C", async () => {
    const session = createTerminalPasteSession();
    session.reset(true);
    const writes: string[] = [];
    const send = async (data: string) => {
      writes.push(data);
      return true;
    };
    const clipboard = deferred<string>();
    const stale = session.paste({
      readText: () => clipboard.promise,
      write: send,
      onReadError: () => {},
    });
    await session.write("\x03", send);
    clipboard.resolve("stale");
    await stale;
    await session.paste({ readText: async () => "fresh", write: send, onReadError: () => {} });
    expect(writes).toEqual(["\x03", "fresh"]);
  });
});

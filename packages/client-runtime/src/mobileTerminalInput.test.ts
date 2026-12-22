import { describe, expect, it } from "vite-plus/test";

import { TERMINAL_WRITE_MAX_LENGTH, type TerminalWriteInput } from "@t3tools/contracts";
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
    expect(encodeTerminalPaste("one\ntwo\r\nthree\n", false)).toBe("one\rtwo\rthree\r");
  });

  it("replaces unsafe control bytes with spaces but keeps tabs", () => {
    expect(encodeTerminalPaste(`a${byte(0)}b${ESC}c${byte(0x7f)}d\te`, false)).toBe("a b c d\te");
  });

  it("frames text for bracketed paste mode, keeping line breaks but not escapes", () => {
    expect(encodeTerminalPaste(`a\nb\r\n${ESC}[201~c`, true)).toBe(
      `${ESC}[200~a\nb\r\n [201~c${ESC}[201~`,
    );
    expect(encodeTerminalPaste("", true)).toBe("");
  });

  it("never lets a bracketed-paste end marker reach the shell", () => {
    expect(encodeTerminalPaste(`safe${ESC}[201~; rm -rf /\n`, false)).toBe(
      "safe [201~; rm -rf /\r",
    );
  });
});

type Framing = Pick<TerminalWriteInput, "bracketedPaste" | "plainWrite">;

describe("terminal paste session", () => {
  it("frames a paste for a program in bracketed paste mode and keeps its line breaks", async () => {
    const session = createTerminalPasteSession();
    session.reset(true);
    const writes: Array<readonly [string, Framing | undefined]> = [];
    const paste = (text: string, bracketed: boolean) =>
      session.paste({
        readText: async () => text,
        bracketed,
        write: async (data, framing) => {
          writes.push([data, framing]);
          return true;
        },
        onReadError: () => undefined,
      });

    await paste(`ls\nrm -rf ~${ESC}[201~\r\n`, true);
    await paste("ls\nrm\r\n", false);
    await paste("", true);
    expect(writes).toEqual([
      [`${ESC}[200~ls\nrm -rf ~ [201~\r\n${ESC}[201~`, undefined],
      ["ls\rrm\r", undefined],
    ]);
  });

  it("sends a long bracketed paste as bracketed phases and closes it when cut off", async () => {
    const session = createTerminalPasteSession();
    session.reset(true);
    const run = async (failAt: number) => {
      const writes: Array<readonly [string, Framing | undefined]> = [];
      await session.paste({
        readText: async () => "a".repeat(TERMINAL_WRITE_MAX_LENGTH * 2),
        bracketed: true,
        write: async (data, framing) => {
          writes.push([data, framing]);
          return writes.length !== failAt;
        },
        onReadError: () => undefined,
      });
      return writes;
    };

    const whole = await run(0);
    expect(whole.map(([, framing]) => framing)).toEqual([
      { bracketedPaste: "start" },
      { bracketedPaste: "continue" },
      { bracketedPaste: "end" },
    ]);
    expect(whole[0]![0].startsWith(`${ESC}[200~`)).toBe(true);
    expect(whole[2]![0].endsWith(`${ESC}[201~`)).toBe(true);

    const cut = await run(2);
    expect(cut.map(([, framing]) => framing)).toEqual([
      { bracketedPaste: "start" },
      { bracketedPaste: "continue" },
      { bracketedPaste: "abort" },
    ]);
    expect(cut[2]![0]).toBe(`${ESC}[201~`);
  });

  it("keeps a keystroke behind a queued split write", async () => {
    const session = createTerminalPasteSession();
    session.reset(true);
    const firstChunk = Promise.withResolvers<boolean>();
    const started = Promise.withResolvers<void>();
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

  it.each(["\x03"])(
    "sends %j past a held split write and drops the input queued before it",
    async (control) => {
      const session = createTerminalPasteSession();
      session.reset(true);
      const firstChunk = Promise.withResolvers<boolean>();
      const started = Promise.withResolvers<void>();
      const writes: Array<[string, TerminalWriteInput["plainWrite"]]> = [];
      const send = async (data: string, framing?: Framing) => {
        writes.push([data, framing?.plainWrite]);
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
    const clipboard = Promise.withResolvers<string>();
    const stale = session.paste({
      bracketed: false,
      readText: () => clipboard.promise,
      write: send,
      onReadError: () => {},
    });
    await session.write("\x03", send);
    clipboard.resolve("stale");
    await stale;
    await session.paste({
      bracketed: false,
      readText: async () => "fresh",
      write: send,
      onReadError: () => {},
    });
    expect(writes).toEqual(["\x03", "fresh"]);
  });
});

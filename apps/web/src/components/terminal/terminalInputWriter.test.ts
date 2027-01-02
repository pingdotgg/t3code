import { TerminalWriteInput } from "@t3tools/contracts/terminal";
import * as Schema from "effect/Schema";
import { describe, expect, it, vi } from "vite-plus/test";

import { createTerminalInputWriter } from "./terminalInputWriter";

const isWriteInput = Schema.is(TerminalWriteInput);
const fitsWrite = (data: string) => isWriteInput({ threadId: "t", terminalId: "default", data });

/** A `send` whose calls stay pending until the test settles them. */
function heldSend() {
  type Framing = Pick<TerminalWriteInput, "bracketedPaste" | "plainWrite" | "afterShellStartup">;
  const sent: Array<{
    readonly chunk: string;
    readonly framing: Framing | undefined;
    readonly settle: (ok: boolean) => void;
  }> = [];
  const waiters: Array<{ readonly count: number; readonly resolve: () => void }> = [];
  return {
    sent,
    chunks: () => sent.map(({ chunk }) => chunk),
    /** Resolves once `count` chunks have been sent. */
    sends: (count: number) =>
      new Promise<void>((resolve) => {
        if (sent.length >= count) resolve();
        else waiters.push({ count, resolve });
      }),
    send: (chunk: string, framing?: Framing) =>
      new Promise<boolean>((settle) => {
        sent.push({ chunk, framing, settle });
        for (const waiter of waiters) if (sent.length >= waiter.count) waiter.resolve();
      }),
  };
}

describe("createTerminalInputWriter", () => {
  const line = '  {"file":"src/日本語.ts","message":"Review 🧑🏽‍💻 café changes"},\n';
  const paste = (length: number) =>
    line.repeat(Math.ceil(length / line.length)).slice(0, length - 1) + "\n";

  it("delivers a bracketed paste over the limit as writes the server accepts", async () => {
    const data = `\x1b[200~${paste(100_000)}\x1b[201~`;
    const sent: string[] = [];
    await createTerminalInputWriter()(data, async (chunk) => {
      sent.push(chunk);
      return true;
    });

    expect(sent).toHaveLength(2);
    expect(sent.every(fitsWrite)).toBe(true);
    expect(sent.join("")).toBe(data);
  });

  it.each(["key", "script"])("orders a paste and later keys after a %s", async (kind) => {
    const write = createTerminalInputWriter();
    const { sent, chunks, sends, send } = heldSend();
    const large = `\x1b[200~${"p".repeat(70_000)}\x1b[201~`;
    const [first, second] = [large.slice(0, 65_536), large.slice(65_536)];

    void write(kind === "script" ? { script: "a" } : "a", send);
    const pasted = write(large, send);
    void write("b", send);
    void write("c", send);
    expect(chunks()).toEqual(["a"]);
    sent[0]!.settle(true);
    await sends(2);
    expect(chunks()).toEqual(["a", first]);

    sent[1]!.settle(true);
    await sends(3);
    expect(chunks()).toEqual(["a", first, second]);
    sent[2]!.settle(true);
    await pasted;
    await sends(4);
    expect(chunks()).toEqual(["a", first, second, "b"]);
    sent[3]!.settle(true);
    await sends(5);
    expect(chunks()).toEqual(["a", first, second, "b", "c"]);
  });

  it("allows prompt answers until the first script chunk is acknowledged", async () => {
    const write = createTerminalInputWriter();
    const { sent, chunks, sends, send } = heldSend();
    const script = "echo test\r".repeat(7_000);
    const running = write({ script }, send);
    const answer = write("y\r", send);
    expect(chunks()).toEqual([script.slice(0, 65_536), "y\r"]);
    expect(sent[0]!.framing).toEqual({ plainWrite: "start", afterShellStartup: true });
    sent[1]!.settle(true);
    await answer;
    sent[0]!.settle(true);
    await sends(3);

    const later = write("next\r", send);
    expect(chunks()).toEqual([script.slice(0, 65_536), "y\r", script.slice(65_536)]);
    sent[2]!.settle(true);
    await running;
    await sends(4);
    expect(sent[3]!.chunk).toBe("next\r");
    sent[3]!.settle(true);
    await later;
  });

  it("dispatches small writes without waiting for acknowledgements and queues a paste behind them", async () => {
    const write = createTerminalInputWriter();
    const { sent, chunks, sends, send } = heldSend();
    const inputs = Array.from({ length: 32 }, (_, index) => `key-${index}`);
    const smallWrites = inputs.map((data) => write(data, send));
    expect(chunks()).toEqual(inputs);

    const large = "p".repeat(70_000);
    const pasted = write(large, send);
    const after = write("after", send);
    // Finishing newer sends first must not let queued input overtake the oldest write.
    for (let index = inputs.length - 1; index > 0; index--) sent[index]!.settle(true);
    await Promise.all(smallWrites.slice(1));
    expect(sent).toHaveLength(32);
    sent[0]!.settle(true);
    await sends(33);
    expect(sent[32]!.chunk).toBe(large.slice(0, 65_536));
    sent[32]!.settle(true);
    await sends(34);
    expect(sent[33]!.chunk).toBe(large.slice(65_536));
    sent[33]!.settle(true);
    await pasted;
    await sends(35);
    expect(sent[34]!.chunk).toBe("after");
    sent[34]!.settle(true);
    await after;
  });

  it.each(["\x03", "\x1b[99;5u"])(
    "sends %j past a split write and cancels the rest of it",
    async (control) => {
      const write = createTerminalInputWriter();
      const { sent, chunks, sends, send } = heldSend();
      const large = "p".repeat(140_000);

      const pasted = write(large, send);
      const enter = write("\r", send);
      const interrupt = write(control, send);
      void write("next", send);
      expect(chunks()).toEqual([large.slice(0, 65_536), control]);
      sent[1]!.settle(true);
      await interrupt;
      sent[0]!.settle(true);
      await sends(3);
      expect(sent[2]).toMatchObject({ chunk: "", framing: { plainWrite: "abort" } });
      sent[2]!.settle(true);
      await pasted;
      await enter;
      await sends(4);
      // The Enter queued for the cancelled paste never follows the interrupt.
      expect(chunks().slice(3)).toEqual(["next"]);
    },
  );

  it("drops the rest of a split write after a failed chunk and keeps later input", async () => {
    const write = createTerminalInputWriter();
    const { sent, chunks, sends, send } = heldSend();

    const pasted = write("q".repeat(140_000), send);
    void write("next", send);
    sent[0]!.settle(false);
    await sends(2);
    sent[1]!.settle(true);
    await pasted;
    await sends(3);

    expect(chunks()).toEqual(["q".repeat(65_536), "", "next"]);
    expect(sent.map(({ framing }) => framing)).toEqual([
      { plainWrite: "start" },
      { plainWrite: "abort" },
      undefined,
    ]);
  });

  it("only reports an interrupted split write once a chunk was dispatched", async () => {
    const write = createTerminalInputWriter();
    const { sent, sends, send } = heldSend();
    const interrupted = vi.fn();
    const recover = vi.fn(async () => true);

    void write("first", send);
    const unstarted = write("p".repeat(70_000), async () => "not-dispatched", recover, interrupted);
    sent[0]!.settle(true);
    await unstarted;
    expect(interrupted).not.toHaveBeenCalled();
    expect(recover).not.toHaveBeenCalled();

    let chunkIndex = 0;
    const partial = write(
      "q".repeat(70_000),
      async () => (chunkIndex++ === 0 ? true : "not-dispatched"),
      recover,
      interrupted,
    );
    await partial;
    expect(interrupted).toHaveBeenCalledTimes(1);
    expect(recover).toHaveBeenCalledTimes(1);
    expect(recover).toHaveBeenCalledWith(false);
    await sends(1);
  });
});

import { TERMINAL_WRITE_MAX_LENGTH } from "@t3tools/contracts/terminal";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";

import {
  isTerminalInterrupt,
  type TerminalWriteFraming,
  writeTerminalInput,
} from "./terminalInput.ts";

const recorder = (fail?: (index: number) => boolean) => {
  const writes: Array<{ readonly length: number; readonly framing: TerminalWriteFraming }> = [];
  const send = (chunk: string, framing: TerminalWriteFraming) =>
    Effect.suspend(() => {
      writes.push({ length: chunk.length, framing });
      return fail?.(writes.length - 1) === true ? Effect.fail("lost" as const) : Effect.void;
    });
  return { writes, send };
};

describe("terminal input, as apps/web's terminalInputWriter", () => {
  it.effect("a long saved script runs in framed pieces instead of failing validation", () =>
    Effect.gen(function* () {
      const { writes, send } = recorder();
      const outcome = yield* writeTerminalInput(
        "x".repeat(TERMINAL_WRITE_MAX_LENGTH * 2 + 1),
        send,
      );
      assert.strictEqual(outcome, "sent");
      assert.deepStrictEqual(
        writes.map((write) => write.framing),
        [{ plainWrite: "start" }, { plainWrite: "continue" }, { plainWrite: "end" }],
      );
      const short = recorder();
      yield* writeTerminalInput("ls\r", short.send);
      assert.deepStrictEqual(short.writes, [{ length: 3, framing: {} }]);
    }),
  );

  it.effect("a bracketed paste is framed as one, and closed with its end marker when stopped", () =>
    Effect.gen(function* () {
      const { writes, send } = recorder();
      let cancelled = false;
      const paste = `\x1b[200~${"y".repeat(TERMINAL_WRITE_MAX_LENGTH * 2)}\x1b[201~`;
      const outcome = yield* writeTerminalInput(
        paste,
        (chunk, framing) =>
          send(chunk, framing).pipe(Effect.tap(() => Effect.sync(() => (cancelled = true)))),
        () => cancelled,
      );
      assert.strictEqual(outcome, "cancelled");
      assert.deepStrictEqual(
        writes.map((write) => write.framing),
        [{ bracketedPaste: "start" }, { bracketedPaste: "abort" }],
      );
    }),
  );

  it.effect("a piece that fails closes the split write and fails", () =>
    Effect.gen(function* () {
      const { writes, send } = recorder((index) => index === 1);
      const result = yield* Effect.result(
        writeTerminalInput("z".repeat(TERMINAL_WRITE_MAX_LENGTH * 3), send),
      );
      assert.strictEqual(result._tag, "Failure");
      assert.deepStrictEqual(
        writes.map((write) => write.framing),
        [{ plainWrite: "start" }, { plainWrite: "continue" }, { plainWrite: "abort" }],
      );
    }),
  );

  it("Ctrl+C or Ctrl+D interrupts as raw bytes and in Kitty keyboard mode, ignoring lock keys", () => {
    assert.isTrue(isTerminalInterrupt("\x03"));
    assert.isTrue(isTerminalInterrupt("\x04"));
    assert.isTrue(isTerminalInterrupt("\x1b[99;5u"));
    assert.isTrue(isTerminalInterrupt("\x1b[100;5u"));
    // Caps Lock (64) and Num Lock (128) ride along with Ctrl.
    assert.isTrue(isTerminalInterrupt("\x1b[99;69u"));
    assert.isTrue(isTerminalInterrupt("\x1b[99;197:1u"));
    assert.isFalse(isTerminalInterrupt("\x1b[99;6u"));
    assert.isFalse(isTerminalInterrupt("\x1b[99;5:3u"));
    assert.isFalse(isTerminalInterrupt("c"));
    assert.isFalse(isTerminalInterrupt(`${"a".repeat(TERMINAL_WRITE_MAX_LENGTH)}\x03`));
  });
});

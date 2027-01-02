import {
  chunkTerminalWrite,
  TERMINAL_BRACKETED_PASTE_END,
  TERMINAL_BRACKETED_PASTE_START,
  type TerminalWriteInput,
  terminalWritePhase,
} from "@t3tools/contracts/terminal";
import * as Effect from "effect/Effect";

export type TerminalWriteFraming = Pick<TerminalWriteInput, "bracketedPaste" | "plainWrite">;

const KITTY_INTERRUPT = /\x1b\[(?:99|100)(?::[\d:]*)?;(\d+)(?::1)?(?:;[\d:]*)?u/g;

/**
 * apps/web's isInterrupt: Ctrl+C or Ctrl+D, as raw control bytes or as Kitty keyboard protocol
 * presses (lock keys ignored), in input that fits one write. It cancels the input before it.
 */
export function isTerminalInterrupt(data: string): boolean {
  if (chunkTerminalWrite(data).length !== 1) return false;
  if (/[\x03\x04]/.test(data)) return true;
  for (const [, modifiers] of data.matchAll(KITTY_INTERRUPT)) {
    if (((Number(modifiers) - 1) & ~(64 | 128)) === 4) return true;
  }
  return false;
}

/**
 * apps/web's terminalInputWriter for one input: past one `terminal.write`, it goes in framed
 * chunks the server holds other input behind. A split write stopped part way is closed with an
 * abort; a failed chunk fails the effect unless a later interrupt superseded the input.
 */
export const writeTerminalInput = Effect.fn("TerminalInput.write")(function* <E, R>(
  data: string,
  send: (chunk: string, framing: TerminalWriteFraming) => Effect.Effect<void, E, R>,
  cancelled: () => boolean = () => false,
) {
  const chunks = chunkTerminalWrite(data);
  const bracketed =
    chunks.length > 1 &&
    data.startsWith(TERMINAL_BRACKETED_PASTE_START) &&
    data.endsWith(TERMINAL_BRACKETED_PASTE_END);
  const abort = bracketed
    ? send(TERMINAL_BRACKETED_PASTE_END, { bracketedPaste: "abort" })
    : send("", { plainWrite: "abort" });
  for (const [index, chunk] of chunks.entries()) {
    if (cancelled()) {
      if (index > 0) yield* Effect.ignore(abort);
      return "cancelled";
    }
    const phase = terminalWritePhase(index, chunks.length);
    const framing: TerminalWriteFraming =
      phase === undefined ? {} : bracketed ? { bracketedPaste: phase } : { plainWrite: phase };
    const result = yield* Effect.result(send(chunk, framing));
    if (result._tag === "Success") continue;
    // The server may have started the split write, so it must be closed.
    if (chunks.length > 1) yield* Effect.ignore(abort);
    if (cancelled()) return "cancelled";
    return yield* Effect.fail(result.failure);
  }
  return "sent";
});

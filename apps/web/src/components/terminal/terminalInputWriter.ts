import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";
import {
  chunkTerminalWrite,
  terminalWritePhase,
  type TerminalWriteInput,
} from "@t3tools/contracts";

// v0.1.12 ignores plainWrite, so it holds no paste. Its RPC decoder rejects empty
// data with this exact string defect before the terminal handler runs.
export function isLegacyPlainWriteAbort(result: AtomCommandResult<unknown, unknown>) {
  if (result._tag !== "Failure" || result.cause.reasons.length !== 1) return false;
  const reason = result.cause.reasons[0];
  return (
    reason?._tag === "Die" &&
    reason.defect === 'Expected a value with a length of at least 1\n  at ["data"]'
  );
}

/** Sends one chunk of terminal input; resolves false when it failed and the rest should drop. */
type SendTerminalChunk = (
  chunk: string,
  framing?: Pick<TerminalWriteInput, "bracketedPaste" | "plainWrite">,
) => Promise<boolean | "not-dispatched">;

/**
 * Orders one terminal's input into writes that fit `terminal.write`. A split write goes one chunk
 * per round trip and later input waits behind it; other writes go out immediately, like keystrokes.
 */
export function createTerminalInputWriter(onIdle = () => {}) {
  let pending: Promise<void> | null = null;
  const immediate = new Set<Promise<void>>();

  let closeInterruptedPaste: (() => Promise<boolean>) | null = null;
  const closePaste = async () => {
    if (closeInterruptedPaste === null) return true;
    if (!(await closeInterruptedPaste())) return false;
    closeInterruptedPaste = null;
    return true;
  };

  const sendChunks = async (
    data: string,
    chunks: ReadonlyArray<string>,
    send: SendTerminalChunk,
    recover: (bracketed: boolean) => Promise<boolean>,
    interrupted: () => void,
  ) => {
    if (closeInterruptedPaste !== null && !(await closePaste())) {
      interrupted();
      return;
    }
    const split = chunks.length > 1;
    const bracketed = split && data.startsWith("\x1b[200~") && data.endsWith("\x1b[201~");
    let opened = false;
    try {
      for (const [index, chunk] of chunks.entries()) {
        const phase = terminalWritePhase(index, chunks.length);
        const result = await send(
          chunk,
          phase ? (bracketed ? { bracketedPaste: phase } : { plainWrite: phase }) : undefined,
        );
        if (result !== true) {
          if (result !== "not-dispatched") opened = split;
          if (opened) interrupted();
          return;
        }
        opened = split;
      }
      opened = false;
    } finally {
      if (opened) {
        closeInterruptedPaste = () => recover(bracketed);
        await closePaste();
      }
    }
  };

  return (
    data: string,
    send: SendTerminalChunk,
    recover: (bracketed: boolean) => Promise<boolean> = async (bracketed) =>
      (await (bracketed
        ? send("\x1b[201~", { bracketedPaste: "abort" })
        : send("", { plainWrite: "abort" }))) === true,
    interrupted = () => {},
  ): Promise<void> => {
    const idle = () => {
      if (pending === null && immediate.size === 0 && closeInterruptedPaste === null) onIdle();
    };
    const chunks = chunkTerminalWrite(data);
    const run = () => sendChunks(data, chunks, send, recover, interrupted);
    if (pending === null && closeInterruptedPaste === null && chunks.length === 1) {
      const current = run();
      immediate.add(current);
      void current.then(
        () => {
          immediate.delete(current);
          idle();
        },
        () => {
          immediate.delete(current);
          idle();
        },
      );
      return current;
    }
    const previous = pending ?? (immediate.size > 0 ? Promise.allSettled(immediate) : null);
    const current = previous === null ? run() : previous.then(run, run);
    pending = current;
    const reset = () => {
      if (pending === current) pending = null;
      idle();
    };
    void current.then(reset, reset);
    return current;
  };
}

const writers = new Map<string, ReturnType<typeof createTerminalInputWriter>>();

/** Retain ordering and framing obligations until acknowledged, across terminal view remounts. */
export function terminalInputWriter(key: string) {
  const existing = writers.get(key);
  if (existing) return existing;
  const writer = createTerminalInputWriter(() => {
    if (writers.get(key) === writer) writers.delete(key);
  });
  writers.set(key, writer);
  return writer;
}

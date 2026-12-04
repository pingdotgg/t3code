import {
  chunkTerminalWrite,
  terminalWritePhase,
  type TerminalWriteInput,
} from "@t3tools/contracts";

/** Sends one chunk of terminal input; resolves false when it failed and the rest should drop. */
type SendTerminalChunk = (
  chunk: string,
  framing?: Pick<TerminalWriteInput, "bracketedPaste" | "plainWrite">,
) => Promise<boolean | "not-dispatched">;

/**
 * Orders one terminal's input into writes that fit `terminal.write`. A split write goes one chunk
 * per round trip and later input waits behind it; other writes go out immediately, like keystrokes.
 * Ctrl+C or Ctrl+D skips the queue and cancels split writes that are still waiting or sending.
 */
export function createTerminalInputWriter(onIdle = () => {}) {
  let pending: Promise<void> | null = null;
  const immediate = new Set<Promise<void>>();
  let interrupts = 0;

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
    generation: number,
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
        if (split && generation !== interrupts) return;
        const phase = terminalWritePhase(index, chunks.length);
        const result = await send(
          chunk,
          phase ? (bracketed ? { bracketedPaste: phase } : { plainWrite: phase }) : undefined,
        );
        if (result !== true) {
          if (result !== "not-dispatched") opened = split;
          if (split) interrupted();
          return;
        }
        opened = split;
      }
      opened = false;
    } finally {
      if (opened) {
        if (bracketed) {
          closeInterruptedPaste = () => recover(true);
          await closePaste();
        } else {
          await recover(false);
        }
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
    const interrupt = chunks.length === 1 && /[\x03\x04]/.test(data);
    if (interrupt) interrupts += 1;
    const generation = interrupts;
    const run = () => sendChunks(data, chunks, send, recover, interrupted, generation);
    if ((pending === null || interrupt) && closeInterruptedPaste === null && chunks.length === 1) {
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

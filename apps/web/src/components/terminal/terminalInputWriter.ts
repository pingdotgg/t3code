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

/**
 * Sends one chunk of terminal input; resolves false when it failed and the rest should drop.
 * `cancelled` turns true once a later Ctrl+C or Ctrl+D supersedes this write, so its failure is expected.
 */
type SendTerminalChunk = (
  chunk: string,
  framing?: Pick<TerminalWriteInput, "bracketedPaste" | "plainWrite" | "afterShellStartup">,
  cancelled?: () => boolean,
) => Promise<boolean | "not-dispatched">;

/**
 * Orders one terminal's input into writes that fit `terminal.write`. A split write goes one chunk
 * per round trip and later input waits behind it; other writes go out immediately, like keystrokes.
 * Ctrl+C or Ctrl+D skips the queue and cancels the input still queued or sending before it.
 */
export function createTerminalInputWriter(onIdle = () => {}) {
  let pending: Promise<void> | null = null;
  const immediate = new Set<Promise<void>>();
  let interrupts = 0;
  let startingScripts = 0;

  let closeInterruptedPaste: (() => Promise<boolean>) | null = null;
  const closePaste = async () => {
    if (closeInterruptedPaste === null) return true;
    if (!(await closeInterruptedPaste())) return false;
    closeInterruptedPaste = null;
    return true;
  };

  const scriptSender =
    (send: SendTerminalChunk): SendTerminalChunk =>
    async (chunk, framing, cancelled) => {
      if (framing && (framing.plainWrite ?? framing.bracketedPaste) !== "start") {
        return send(chunk, framing, cancelled);
      }
      startingScripts++;
      try {
        return await send(chunk, { ...framing, afterShellStartup: true }, cancelled);
      } finally {
        startingScripts--;
      }
    };

  const sendChunks = async (
    data: string,
    chunks: ReadonlyArray<string>,
    send: SendTerminalChunk,
    recover: (bracketed: boolean) => Promise<boolean>,
    interrupted: () => void,
    generation: number,
  ) => {
    const cancelled = () => generation !== interrupts;
    if (closeInterruptedPaste !== null && !(await closePaste())) {
      if (!cancelled()) interrupted();
      return;
    }
    const split = chunks.length > 1;
    const bracketed = split && data.startsWith("\x1b[200~") && data.endsWith("\x1b[201~");
    let opened = false;
    try {
      for (const [index, chunk] of chunks.entries()) {
        if (cancelled()) return;
        const phase = terminalWritePhase(index, chunks.length);
        const result = await send(
          chunk,
          phase ? (bracketed ? { bracketedPaste: phase } : { plainWrite: phase }) : undefined,
          cancelled,
        );
        if (result !== true) {
          if (result !== "not-dispatched") opened = split;
          if (opened && !cancelled()) interrupted();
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
    input: string | { readonly script: string },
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
    const script = typeof input !== "string";
    const data = script ? input.script : input;
    const chunks = chunkTerminalWrite(data);
    const interrupt = chunks.length === 1 && isInterrupt(data);
    if (interrupt) interrupts += 1;
    const generation = interrupts;
    const run = () =>
      sendChunks(
        data,
        chunks,
        script ? scriptSender(send) : send,
        recover,
        interrupted,
        generation,
      );
    // Let keystrokes answer a startup prompt. Once the first chunk reaches the PTY,
    // the server holds any racing input until the split write ends.
    const promptInput = !script && startingScripts > 0;
    if (
      (pending === null || interrupt || promptInput) &&
      closeInterruptedPaste === null &&
      chunks.length === 1
    ) {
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

const KITTY_INTERRUPT = /\x1b\[(?:99|100)(?::[\d:]*)?;(\d+)(?::1)?(?:;[\d:]*)?u/g;
/** Ctrl+C or Ctrl+D, as raw control bytes or as Kitty keyboard protocol presses (lock keys ignored). */
function isInterrupt(data: string) {
  if (/[\x03\x04]/.test(data)) return true;
  for (const [, modifiers] of data.matchAll(KITTY_INTERRUPT)) {
    if (((Number(modifiers) - 1) & ~(64 | 128)) === 4) return true;
  }
  return false;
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

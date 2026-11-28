import {
  chunkTerminalWrite,
  TERMINAL_BRACKETED_PASTE_END,
  terminalWritePhase,
  type TerminalWriteInput,
} from "@t3tools/contracts";

import { encodeTerminalPaste } from "./terminalInput";

type WriteFraming = Pick<TerminalWriteInput, "bracketedPaste" | "plainWrite">;
type WriteChunk = (data: string, framing?: WriteFraming) => Promise<boolean>;

interface TerminalPasteInput {
  readonly readText: () => Promise<string>;
  /** The program asked for bracketed paste (DECSET 2004). */
  readonly bracketed: boolean;
  readonly write: WriteChunk;
  readonly onReadError: (cause: unknown) => void;
}

export interface TerminalPasteSession {
  readonly reset: (active: boolean) => void;
  /** True until the terminal's liveness changes (stop, start or restart) after this call. */
  readonly liveness: () => () => boolean;
  readonly write: (data: string, send: WriteChunk) => Promise<void>;
  readonly paste: (input: TerminalPasteInput) => Promise<void>;
}

export function createTerminalPasteSession(): TerminalPasteSession {
  let liveTarget: object | null = null;
  let latestRequest = 0;
  let writeTail: Promise<void> | null = null;

  const writeChunks = (
    data: string,
    send: WriteChunk,
    isCurrent: () => boolean,
    queueSingle: boolean,
    bracketed = false,
  ) => {
    const chunks = chunkTerminalWrite(data);
    const run = async () => {
      let started = false;
      try {
        for (const [index, chunk] of chunks.entries()) {
          if (!isCurrent()) return;
          const phase = terminalWritePhase(index, chunks.length);
          started ||= phase === "start";
          const framing: WriteFraming | undefined =
            phase === undefined
              ? undefined
              : bracketed
                ? { bracketedPaste: phase }
                : { plainWrite: phase };
          if (!(await send(chunk, framing))) return;
        }
        started = false;
      } finally {
        if (started) {
          await (bracketed
            ? send(TERMINAL_BRACKETED_PASTE_END, { bracketedPaste: "abort" })
            : send("", { plainWrite: "abort" }));
        }
      }
    };
    if (writeTail === null && !queueSingle && chunks.length <= 1) return run();
    const pending = (writeTail ?? Promise.resolve()).then(run, run);
    writeTail = pending;
    const clear = () => {
      if (writeTail === pending) writeTail = null;
    };
    void pending.then(clear, clear);
    return pending;
  };

  return {
    reset(active) {
      liveTarget = active ? {} : null;
    },

    liveness() {
      const target = liveTarget;
      return () => liveTarget === target;
    },

    async write(data, send) {
      // Input can arrive before the first attach snapshot sets liveness; the caller gates on running.
      const target = liveTarget;
      await writeChunks(data, send, () => liveTarget === target, false);
    },

    async paste({ readText, bracketed, write, onReadError }) {
      const target = liveTarget;
      if (target === null) {
        return;
      }
      const request = ++latestRequest;
      const isCurrent = () => liveTarget === target && latestRequest === request;

      let text: string;
      try {
        text = await readText();
      } catch (cause) {
        onReadError(cause);
        return;
      }

      if (!isCurrent()) {
        return;
      }

      await writeChunks(encodeTerminalPaste(text, bracketed), write, isCurrent, true, bracketed);
    },
  };
}

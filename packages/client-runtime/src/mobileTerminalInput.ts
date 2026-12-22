import {
  chunkTerminalWrite,
  TERMINAL_BRACKETED_PASTE_END,
  TERMINAL_BRACKETED_PASTE_START,
  terminalWritePhase,
  type ExecutionEnvironmentPlatformOs,
  type TerminalWriteInput,
} from "@t3tools/contracts";

export type PendingModifier = "ctrl" | "meta";
export type HostPlatform = "mac" | "linux" | "windows" | "unknown";

type ModifiedTerminalInput =
  | { readonly kind: "write"; readonly data: string }
  | { readonly kind: "paste" };

const UNSAFE_PASTE_BYTES = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

function applyCtrlModifier(input: string): string {
  const firstCharacter = input[0];
  if (!firstCharacter) {
    return input;
  }

  const lowerCharacter = firstCharacter.toLowerCase();
  if (lowerCharacter >= "a" && lowerCharacter <= "z") {
    return String.fromCharCode(lowerCharacter.charCodeAt(0) - 96);
  }

  if (firstCharacter === "@" || firstCharacter === " ") return "\u0000";
  if (firstCharacter === "[") return "\u001b";
  if (firstCharacter === "\\") return "\u001c";
  if (firstCharacter === "]") return "\u001d";
  if (firstCharacter === "^") return "\u001e";
  if (firstCharacter === "_" || input === "/") return "\u001f";
  if (firstCharacter === "?") return "\u007f";
  // Terminals send these controls for digits too, such as Ctrl+6 to switch files in Vim.
  if (/^[2-8]$/.test(input)) {
    return "\u0000\u001b\u001c\u001d\u001e\u001f\u007f"[Number(input) - 2]!;
  }

  return input;
}

/** Use the device clipboard for host paste chords; forwarding Ctrl+V to PowerShell pastes the host clipboard. */
export function resolveModifiedTerminalInput(input: {
  readonly data: string;
  readonly modifier: PendingModifier;
  readonly hostPlatform: HostPlatform;
}): ModifiedTerminalInput {
  const pasteModifier: PendingModifier = input.hostPlatform === "mac" ? "meta" : "ctrl";
  if (input.modifier === pasteModifier && input.data.toLowerCase() === "v") {
    return { kind: "paste" };
  }

  if (
    input.data.length === 3 &&
    input.data.startsWith("\u001b[") &&
    /[ABCD]/.test(input.data.charAt(2))
  ) {
    return { kind: "write", data: `\u001b[1;${input.modifier === "ctrl" ? 5 : 3}${input.data[2]}` };
  }

  return {
    kind: "write",
    data: input.modifier === "ctrl" ? applyCtrlModifier(input.data) : `\u001b${input.data}`,
  };
}

/**
 * Strips unsafe controls, like Ghostty's paste encoder. A program in bracketed paste mode gets the
 * text framed; otherwise line breaks become CR, since raw-mode TUIs read LF as Ctrl+J.
 */
export function encodeTerminalPaste(text: string, bracketed: boolean): string {
  if (text.length === 0) return "";
  const safe = text.replace(UNSAFE_PASTE_BYTES, " ");
  return bracketed
    ? TERMINAL_BRACKETED_PASTE_START + safe + TERMINAL_BRACKETED_PASTE_END
    : safe.replace(/\r\n|\n/g, "\r");
}

/** Returns null for unknown OSes so callers can try weaker signals. */
export function hostPlatformFromOs(os: ExecutionEnvironmentPlatformOs | null): HostPlatform | null {
  if (os === "darwin") return "mac";
  if (os === "linux") return "linux";
  if (os === "windows") return "windows";
  return null;
}

type WriteFraming = Pick<TerminalWriteInput, "bracketedPaste" | "plainWrite">;
type WriteChunk = (data: string, framing?: WriteFraming) => Promise<boolean>;

interface TerminalPasteInput {
  readonly readText: () => Promise<string>;
  /** The program asked for bracketed paste (DECSET 2004). */
  readonly bracketed: boolean;
  readonly write: WriteChunk;
  readonly onReadError: (cause: unknown) => void;
}

interface TerminalPasteSession {
  readonly reset: (active: boolean) => void;
  readonly write: (data: string, send: WriteChunk) => Promise<void>;
  readonly paste: (input: TerminalPasteInput) => Promise<void>;
}

export function createTerminalPasteSession(): TerminalPasteSession {
  let liveTarget: object | null = null;
  let latestRequest = 0;
  let writeTail: Promise<void> | null = null;
  let interrupts = 0;

  const writeChunks = (
    data: string,
    send: WriteChunk,
    isCurrent: () => boolean,
    queueSingle: boolean,
    bracketed = false,
  ) => {
    const chunks = chunkTerminalWrite(data);
    // Ctrl+C or Ctrl+D skips the queue and cancels the input still queued or sending before it.
    const interrupt = !queueSingle && chunks.length === 1 && /[\x03\x04]/.test(data);
    if (interrupt) {
      interrupts += 1;
      // Also drop a paste whose clipboard read is still pending.
      latestRequest += 1;
    }
    const generation = interrupts;
    const run = async () => {
      let started = false;
      try {
        for (const [index, chunk] of chunks.entries()) {
          if (!isCurrent() || generation !== interrupts) return;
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
    if ((writeTail === null || interrupt) && !queueSingle && chunks.length <= 1) return run();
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

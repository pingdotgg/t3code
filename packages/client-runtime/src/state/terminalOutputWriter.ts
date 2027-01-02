import {
  hasEvictedModes,
  INITIAL_TERMINAL_OUTPUT_CURSOR,
  readTerminalOutputUpdate,
  type TerminalOutputState,
} from "./terminalOutput.ts";

/** One writer per mounted native view; intermediate snapshots can be coalesced safely. */
export function createTerminalOutputWriter(
  writeOutput: (data: string, reset: boolean) => void | Promise<void>,
) {
  let cursor = INITIAL_TERMINAL_OUTPUT_CURSOR;
  let delivered: TerminalOutputState | null = null;
  let pending: TerminalOutputState | null = null;
  let draining: Promise<void> | null = null;
  let disposed = false;

  async function drain() {
    let recovering = false;
    try {
      while (pending !== null) {
        if (disposed) return;
        const output = pending;
        pending = null;
        const update = readTerminalOutputUpdate(output, cursor);
        try {
          if (update.type !== "none") {
            const completion = writeOutput(update.data, update.type === "reset");
            // Nitro can request replay in the next microtask. Commit synchronous writes before it.
            if (completion !== undefined) await completion;
          }
        } catch (error) {
          if (disposed) return;
          // A rejected command may have partially applied. Replay the latest retained history
          // once per drain; a persistent native failure must settle instead of spinning.
          cursor = INITIAL_TERMINAL_OUTPUT_CURSOR;
          delivered = null;
          pending ??= output;
          if (recovering) throw error;
          recovering = true;
          continue;
        }
        if (disposed) return;
        cursor = update.cursor;
        delivered = output;
      }
    } finally {
      draining = null;
    }
  }

  return {
    replay() {
      // Without evicted modes, what the native view buffered replays the same.
      if (delivered === null || !hasEvictedModes(delivered)) return undefined;
      const reset = readTerminalOutputUpdate(delivered, INITIAL_TERMINAL_OUTPUT_CURSOR);
      if (reset.type !== "reset") return undefined;
      // A new emulator never saw an unfinished sequence that the old one entered.
      cursor = reset.cursor;
      return reset.data;
    },
    write(output: TerminalOutputState): Promise<void> {
      if (disposed) return Promise.resolve();
      pending = output;
      draining ??= Promise.resolve().then(drain);
      return draining;
    },
    dispose() {
      disposed = true;
      delivered = null;
      pending = null;
    },
  };
}

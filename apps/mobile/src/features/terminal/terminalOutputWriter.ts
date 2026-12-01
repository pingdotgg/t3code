import {
  createPromptRedrawFilter,
  INITIAL_TERMINAL_OUTPUT_CURSOR,
  readTerminalOutputUpdate,
  terminalOutputWrites,
  type TerminalOutputState,
  type TerminalOutputWrite,
} from "@t3tools/client-runtime/state/terminal";

/**
 * One writer per mounted native view; intermediate snapshots can be coalesced safely. Each
 * write carries the PTY grid its output was written for, so the view resizes in step with it.
 * `keepPrompts` is for a view that resizes apart from the PTY, where a prompt it cleared
 * might never be redrawn.
 */
export function createTerminalOutputWriter(
  writeOutput: (write: TerminalOutputWrite) => Promise<void>,
  keepPrompts: () => boolean = () => false,
) {
  let cursor = INITIAL_TERMINAL_OUTPUT_CURSOR;
  let pending: TerminalOutputState | null = null;
  let draining: Promise<void> | null = null;
  let disposed = false;
  let grid: TerminalOutputWrite["grid"] = null;
  const promptRedrawFilter = createPromptRedrawFilter();

  async function deliver(output: TerminalOutputState) {
    const update = readTerminalOutputUpdate(output, cursor);
    for (const write of terminalOutputWrites(update)) {
      if (write.reset) promptRedrawFilter.reset();
      const data = keepPrompts()
        ? promptRedrawFilter.filter(write.data)
        : promptRedrawFilter.reset() + write.data;
      await writeOutput({ ...write, data });
      grid = write.grid;
    }
    // A resize with no output after it still has to reach the view.
    const latest = output.resizes.at(-1);
    if (latest !== undefined && (latest.cols !== grid?.cols || latest.rows !== grid.rows)) {
      grid = { cols: latest.cols, rows: latest.rows };
      await writeOutput({ data: "", reset: false, grid, history: false });
    }
    cursor = update.cursor;
  }

  async function drain() {
    let recovering = false;
    try {
      while (pending !== null) {
        if (disposed) return;
        const output = pending;
        pending = null;
        try {
          await deliver(output);
        } catch (error) {
          if (disposed) return;
          // A rejected command may have partially applied. Replay the latest retained history
          // once per drain; a persistent native failure must settle instead of spinning.
          cursor = INITIAL_TERMINAL_OUTPUT_CURSOR;
          pending ??= output;
          if (recovering) throw error;
          recovering = true;
        }
      }
    } finally {
      draining = null;
    }
  }

  return {
    write(output: TerminalOutputState): Promise<void> {
      if (disposed) return Promise.resolve();
      pending = output;
      draining ??= Promise.resolve().then(drain);
      return draining;
    },
    dispose() {
      disposed = true;
      pending = null;
    },
  };
}

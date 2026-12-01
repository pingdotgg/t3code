// @effect-diagnostics globalTimers:off - The composer owns these cancellable timers outside an Effect runtime.
import type { PluginDraftSnapshot } from "@t3tools/contracts";

function isShareableDraft(text: string): boolean {
  return text.length <= 32_000 && !text.includes("t3-context://");
}

interface DraftSyncOptions {
  readonly apply: (text: string) => void;
  readonly conflictChanged: (conflict: boolean) => void;
  readonly save: (base: number, text: string) => Promise<PluginDraftSnapshot | null>;
}

export function createDraftSyncController(initial: string, options: DraftSyncOptions) {
  let local = initial;
  let base: PluginDraftSnapshot | null = null;
  let conflict = false;
  let pending: { revision: number; text: string } | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let maxWait: ReturnType<typeof setTimeout> | undefined;
  let closed = false;

  function markConflict(next: boolean) {
    if (next === conflict) return;
    conflict = next;
    if (!closed) options.conflictChanged(next);
  }

  function flush() {
    clearTimeout(timer);
    clearTimeout(maxWait);
    maxWait = undefined;
    if (!base || conflict || pending || local === base.text || !isShareableDraft(local)) return;
    const pushed = { revision: base.revision, text: local };
    pending = pushed;
    void options.save(pushed.revision, pushed.text).then(
      (next) => {
        if (next) receive(next);
        pending = null;
        if (next && !closed) schedule();
      },
      () => {
        pending = null;
      },
    );
  }

  function schedule() {
    clearTimeout(timer);
    if (closed || !base || conflict || local === base.text || !isShareableDraft(local)) {
      clearTimeout(maxWait);
      maxWait = undefined;
      return;
    }
    timer = setTimeout(flush, local === "" ? 0 : 750);
    maxWait ??= setTimeout(flush, 8_000);
  }

  function receive(next: PluginDraftSnapshot) {
    if (closed || (base && next.revision < base.revision)) return;
    if (base?.revision === next.revision) {
      schedule();
      return;
    }
    const previous = base;
    base = next;
    const isOwnWrite =
      pending !== null && pending.revision + 1 === next.revision && pending.text === next.text;
    if (isOwnWrite || local === next.text || (previous === null && next.revision === 0)) {
      markConflict(false);
    } else if ((previous?.text ?? "") === local && isShareableDraft(local)) {
      local = next.text;
      options.apply(local);
      markConflict(false);
    } else {
      markConflict(true);
    }
    schedule();
  }

  return {
    receive,
    edit(text: string) {
      local = text;
      if (base?.text === text) markConflict(false);
      schedule();
    },
    choose(source: "local" | "remote") {
      if (!base || !conflict) return;
      if (source === "remote") {
        local = base.text;
        options.apply(local);
      }
      markConflict(false);
      schedule();
    },
    flush,
    close() {
      flush();
      closed = true;
    },
  };
}

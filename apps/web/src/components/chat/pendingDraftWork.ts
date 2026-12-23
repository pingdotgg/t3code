import { msg } from "gt-react";
import { useSyncExternalStore } from "react";
import type { MessageResolver } from "~/i18n/messages";
import { hasPendingKeys } from "./pendingKeys";
import { toastManager } from "../ui/toast";
import { invalidatePendingSubmit } from "./preparingComposerImages";

// Count per draft so overlapping pastes cannot release each other and strand chips.
class PendingDraftWork {
  private readonly counts = new Map<string, number>();
  private readonly skillTextReads = new Set<string>();
  private readonly waiters = new Map<string, Set<() => void>>();
  private readonly listeners = new Set<() => void>();

  private emit(): void {
    for (const listener of this.listeners) listener();
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  begin(draftKey: string): void {
    const previous = this.counts.get(draftKey) ?? 0;
    this.counts.set(draftKey, previous + 1);
    if (previous === 0) this.emit();
  }

  end(draftKey: string): void {
    const remaining = (this.counts.get(draftKey) ?? 0) - 1;
    if (remaining > 0) this.counts.set(draftKey, remaining);
    else {
      const hadWork = this.counts.delete(draftKey);
      if (hadWork) this.emit();
      for (const finish of this.waiters.get(draftKey) ?? []) finish();
    }
  }

  async stageAttachment(draftKey: string, stage: () => Promise<boolean>) {
    this.begin(draftKey);
    let staged = false;
    try {
      staged = await stage();
      return staged;
    } finally {
      if (!staged) invalidatePendingSubmit(draftKey);
      this.end(draftKey);
    }
  }

  wait(draftKey: string, signal: AbortSignal) {
    if (!this.has(draftKey) || signal.aborted) return;
    return new Promise<void>((resolve) => {
      const waiters = this.waiters.get(draftKey) ?? new Set<() => void>();
      const finish = () => {
        waiters.delete(finish);
        if (waiters.size === 0) this.waiters.delete(draftKey);
        signal.removeEventListener("abort", finish);
        resolve();
      };
      this.waiters.set(draftKey, waiters);
      waiters.add(finish);
      signal.addEventListener("abort", finish, { once: true });
    });
  }

  /** A `:skill-name` read holds the send like an import, but leaves no chip to wait on. */
  async readSkillText(draftKey: string, read: () => Promise<void>) {
    this.begin(draftKey);
    this.skillTextReads.add(draftKey);
    try {
      await read();
    } finally {
      this.skillTextReads.delete(draftKey);
      this.end(draftKey);
    }
  }

  readingSkillText(draftKey: string): boolean {
    return this.skillTextReads.has(draftKey);
  }

  has(draftKey: string): boolean {
    return (this.counts.get(draftKey) ?? 0) > 0;
  }
}

// Keep claims across composer remounts.
export const pendingDraftWork = new PendingDraftWork();

const subscribePendingDraftWork = (listener: () => void) => pendingDraftWork.subscribe(listener);

export function useHasPendingDraftWork(draftKey: string): boolean {
  return useSyncExternalStore(
    subscribePendingDraftWork,
    () => pendingDraftWork.has(draftKey),
    () => false,
  );
}

export function notifyIfDraftWorkPending(draftKey: string, resolve: MessageResolver): boolean {
  if (hasPendingKeys(draftKey)) {
    toastManager.add({
      type: "info",
      title: resolve(msg("Secure or remove pending keys before sending.")),
    });
    return true;
  }
  if (!pendingDraftWork.has(draftKey)) return false;
  toastManager.add(
    pendingDraftWork.readingSkillText(draftKey)
      ? {
          type: "info",
          title: resolve(msg("Still inserting skill instructions into this message.")),
          description: resolve(msg("Send again once they appear in the draft.")),
        }
      : {
          type: "info",
          title: resolve(msg("Still bringing attached context into this message.")),
          description: resolve(msg("Send again once its chip resolves.")),
        },
  );
  return true;
}

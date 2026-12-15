import { invalidatePendingSubmit } from "./preparingComposerImages";

// Count per draft so overlapping pastes cannot release each other and strand chips.
class PendingDraftWork {
  private readonly counts = new Map<string, number>();
  private readonly waiters = new Map<string, Set<() => void>>();

  begin(draftKey: string): void {
    this.counts.set(draftKey, (this.counts.get(draftKey) ?? 0) + 1);
  }

  end(draftKey: string): void {
    const remaining = (this.counts.get(draftKey) ?? 0) - 1;
    if (remaining > 0) this.counts.set(draftKey, remaining);
    else {
      this.counts.delete(draftKey);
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

  has(draftKey: string): boolean {
    return (this.counts.get(draftKey) ?? 0) > 0;
  }
}

// Keep claims across composer remounts.
export const pendingDraftWork = new PendingDraftWork();

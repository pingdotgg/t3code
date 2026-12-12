import type { AtomCommandResult } from "@t3tools/client-runtime/state/runtime";

export interface FileSaveCoordinatorOptions<A, E> {
  readonly debounceMs: number;
  /** A paused draft returns null and stays pending. */
  readonly persist: (contents: string) => Promise<AtomCommandResult<A, E>> | null;
  readonly onPendingChange: (pending: boolean) => void;
  /** Return false when another editor has newer unsaved contents. */
  readonly onConfirmed: (contents: string, result: A) => boolean | void;
  /** Called for every write that does not succeed; the draft stays pending. */
  readonly onFailed?: (result: AtomCommandResult<A, E>) => void;
  /** Called when a write pass ends with nothing further scheduled. */
  readonly onSettled?: () => void;
}

export class FileSaveCoordinator<A = unknown, E = unknown> {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private latestContents: string | null = null;
  private lastChangeAt = 0;
  private saving = false;
  private disposed = false;
  private flushing = false;
  /** Set when the editor flushes or closes during a write, so a failed write of the newest draft is retried once. */
  private retryFailedWrite = false;

  constructor(private readonly options: FileSaveCoordinatorOptions<A, E>) {}

  change(contents: string): void {
    if (this.disposed) return;
    this.latestContents = contents;
    this.lastChangeAt = Date.now();
    this.options.onPendingChange(true);
    this.schedule(this.options.debounceMs);
  }

  /** The newest contents not yet written, which is the last write this coordinator will make. */
  get unconfirmedContents(): string | null {
    return this.latestContents;
  }

  /** Writes the newest draft now instead of after the debounce, then any draft queued behind it. */
  flush(): void {
    this.clearTimer();
    this.flushing = true;
    this.retryFailedWrite = this.saving;
    void this.persistLatest();
  }

  dispose(): void {
    this.disposed = true;
    this.clearTimer();
    this.retryFailedWrite = this.saving;
    if (this.latestContents !== null) void this.persistLatest();
  }

  discard(): void {
    this.clearTimer();
    this.latestContents = null;
    this.options.onPendingChange(false);
  }

  private schedule(delay: number): void {
    this.clearTimer();
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.persistLatest();
    }, delay);
  }

  private clearTimer(): void {
    if (this.timer === null) return;
    clearTimeout(this.timer);
    this.timer = null;
  }

  private async persistLatest(): Promise<void> {
    if (this.saving) return;
    const contents = this.latestContents;
    const write = contents !== null ? this.options.persist(contents) : null;
    if (contents === null || write === null) {
      this.settle();
      return;
    }
    this.saving = true;
    const result = await write;
    const succeeded = result._tag === "Success";
    // Edits followed by undo can return to the exact text already in flight.
    const wroteLatest = contents === this.latestContents;
    let confirmed = false;
    if (succeeded) {
      if (wroteLatest) this.latestContents = null;
      confirmed = this.options.onConfirmed(contents, result.value) !== false;
    } else {
      this.options.onFailed?.(result);
    }

    this.saving = false;
    const retry = this.retryFailedWrite && !succeeded && wroteLatest;
    // Keep the retry for the newest draft when an older write finished first.
    if (wroteLatest) this.retryFailedWrite = false;
    if (wroteLatest && !retry) {
      if (confirmed) this.options.onPendingChange(false);
      this.settle();
      return;
    }

    const remainingDebounce = Math.max(
      0,
      this.options.debounceMs - (Date.now() - this.lastChangeAt),
    );
    if (this.disposed || this.flushing) {
      void this.persistLatest();
    } else {
      this.schedule(remainingDebounce);
    }
  }

  private settle(): void {
    this.flushing = false;
    this.retryFailedWrite = false;
    this.options.onSettled?.();
  }
}

/** Runs `fn` with the latest arguments once `wait` ms pass without another call. */
export class Debouncer<TArgs extends ReadonlyArray<unknown> = []> {
  private readonly fn: (...args: TArgs) => void;
  private readonly wait: number;
  private pending: { readonly timer: ReturnType<typeof setTimeout>; readonly args: TArgs } | null =
    null;

  constructor(fn: (...args: TArgs) => void, options: { readonly wait: number }) {
    this.fn = fn;
    this.wait = options.wait;
  }

  get isPending(): boolean {
    return this.pending !== null;
  }

  maybeExecute(...args: TArgs): void {
    this.cancel();
    this.pending = { timer: setTimeout(() => this.flush(), this.wait), args };
  }

  cancel(): void {
    if (this.pending !== null) clearTimeout(this.pending.timer);
    this.pending = null;
  }

  flush(): void {
    const pending = this.pending;
    if (pending === null) return;
    this.cancel();
    this.fn(...pending.args);
  }
}

export class Debouncer<TArgs extends ReadonlyArray<unknown> = []> {
  private readonly fn: (...args: TArgs) => void;
  private readonly wait: number;
  private timeoutId: ReturnType<typeof setTimeout> | undefined;
  private lastArgs: TArgs | undefined;

  constructor(fn: (...args: TArgs) => void, options: { readonly wait: number }) {
    this.fn = fn;
    this.wait = options.wait;
  }

  maybeExecute(...args: TArgs): void {
    this.lastArgs = args;
    if (this.timeoutId !== undefined) {
      clearTimeout(this.timeoutId);
    }
    this.timeoutId = setTimeout(() => {
      this.timeoutId = undefined;
      const pendingArgs = this.lastArgs;
      this.lastArgs = undefined;
      if (pendingArgs !== undefined) {
        this.fn(...pendingArgs);
      }
    }, this.wait);
  }

  cancel(): void {
    if (this.timeoutId !== undefined) {
      clearTimeout(this.timeoutId);
      this.timeoutId = undefined;
    }
    this.lastArgs = undefined;
  }

  flush(): void {
    if (this.timeoutId === undefined) return;
    clearTimeout(this.timeoutId);
    this.timeoutId = undefined;
    const pendingArgs = this.lastArgs;
    this.lastArgs = undefined;
    if (pendingArgs !== undefined) {
      this.fn(...pendingArgs);
    }
  }
}

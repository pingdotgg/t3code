// Runs in an agent tab's own world where the browser has no debugger protocol (Firefox and
// Safari): it keeps `alert`, `confirm` and `prompt` from blocking the page, and records what
// the page logs and loads. Self-contained, as `pageAgent` is: the browser serializes it.

export interface ShimAnswer {
  readonly accept: boolean;
  readonly promptText?: string;
}

export interface ShimDialog {
  readonly type: string;
  readonly message: string;
  readonly defaultValue: string;
  readonly answered: ShimAnswer;
}

export type ShimCommand =
  /**
   * `native`: the user has the tab, so the page's dialogs are the browser's own and nothing is
   * recorded. `sinceMs`: when they last gave it back; what the page loaded before is left out.
   */
  | { readonly kind: "install"; readonly native: boolean; readonly sinceMs?: number }
  | { readonly kind: "remove" }
  | { readonly kind: "dialog" }
  | { readonly kind: "answer"; readonly accept: boolean; readonly promptText?: string }
  | { readonly kind: "diagnostics"; readonly origin: string };

export type ShimResult =
  | { readonly installed: boolean }
  | { readonly dialog?: ShimDialog }
  | { readonly moved: true }
  | {
      readonly consoleEntries: ReadonlyArray<unknown>;
      readonly networkEntries: ReadonlyArray<unknown>;
    };

/**
 * A page cannot be held on a dialog from a script, so each one is answered as it opens: with
 * the answer the agent set for the next one, once, or else dismissed (`confirm` gives false,
 * `prompt` null). Each is kept, with its answer, until the agent answers it, so status shows
 * what the page asked and got.
 */
export function pageShim(command: ShimCommand): ShimResult {
  const KEY = "__t3AgentShim";
  const LIMIT = 200;
  const TEXT_LIMIT = 2_000;
  const URL_LIMIT = 2_048;
  const DIALOG_LIMIT = 10;

  interface State {
    inert: boolean;
    native: boolean;
    sinceMs: number;
    armed: ShimAnswer | undefined;
    readonly dialogs: Array<ShimDialog>;
    readonly console: Array<object>;
    readonly network: Array<object>;
    readonly undo: Array<() => void>;
  }
  const host = globalThis as unknown as Record<string, unknown>;
  const existing = host[KEY] as State | undefined;

  switch (command.kind) {
    case "dialog":
      return existing?.dialogs[0] === undefined ? {} : { dialog: existing.dialogs[0] };
    case "answer": {
      if (existing === undefined) return { installed: false };
      existing.dialogs.shift();
      existing.armed = {
        accept: command.accept,
        ...(command.promptText === undefined ? {} : { promptText: command.promptText }),
      };
      return { installed: true };
    }
    case "diagnostics":
      if (location.origin !== command.origin) return { moved: true };
      return {
        consoleEntries: existing?.console.slice() ?? [],
        networkEntries: existing?.network.slice() ?? [],
      };
    case "remove":
      if (existing === undefined) return { installed: false };
      existing.inert = true;
      for (const undo of existing.undo.splice(0)) {
        try {
          undo();
        } catch {
          // The page may have frozen what it was given; the shim stays inert.
        }
      }
      delete host[KEY];
      return { installed: false };
    case "install":
      if (existing !== undefined) {
        existing.native = command.native;
        existing.sinceMs = Math.max(existing.sinceMs, command.sinceMs ?? 0);
        return { installed: false };
      }
  }

  const state: State = {
    inert: false,
    native: command.native,
    sinceMs: command.sinceMs ?? 0,
    armed: undefined,
    dialogs: [],
    console: [],
    network: [],
    undo: [],
  };
  Object.defineProperty(host, KEY, { value: state, configurable: true, enumerable: false });

  const push = (buffer: Array<object>, entry: object) => {
    if (state.native) return;
    buffer.push(entry);
    if (buffer.length > LIMIT) buffer.splice(0, buffer.length - LIMIT);
  };
  // oxlint-disable-next-line effecttsgo/global-date -- runs in the page, where there is no Effect
  const isoAt = (ms: number) => new Date(ms).toISOString();
  // oxlint-disable-next-line effecttsgo/global-date -- runs in the page, where there is no Effect
  const now = () => new Date().toISOString();
  const urlOf = (url: string) => {
    const data = /^\s*data:([^,;]*)/i.exec(url);
    if (data === null) return url.slice(0, URL_LIMIT);
    const type = (data[1] ?? "").trim();
    return `data:${/^[\w.+-]{1,64}\/[\w.+-]{1,64}$/.test(type) ? type : ""},…`;
  };
  // Cheap, as a console call is: an object reads as its kind, not its contents.
  const describe = (value: unknown): string => {
    try {
      if (typeof value === "string") return value;
      if (value instanceof Error) return value.stack || `${value.name}: ${value.message}`;
      if (typeof value === "function") return `function ${value.name}`;
      if (value === null || typeof value !== "object") return String(value);
      if (Array.isArray(value)) return `Array(${value.length})`;
      return Object.prototype.toString.call(value).slice(8, -1);
    } catch {
      return "Object";
    }
  };
  const log = (level: string, args: ReadonlyArray<unknown>, source?: string) => {
    if (state.inert) return;
    try {
      push(state.console, {
        level,
        text: args.map(describe).join(" ").slice(0, TEXT_LIMIT),
        timestamp: now(),
        ...(source === undefined ? {} : { source }),
      });
    } catch {
      // Recording never breaks the page's own call.
    }
  };

  /** Puts `replacement` in place of `owner[name]`, and takes it out again if still there. */
  const replace = (owner: Record<string, unknown>, name: string, replacement: unknown) => {
    const original = owner[name];
    owner[name] = replacement;
    state.undo.push(() => {
      if (owner[name] === replacement) owner[name] = original;
    });
    return original as (...args: Array<unknown>) => unknown;
  };

  const consoleObject = console as unknown as Record<string, unknown>;
  // The levels as the debugger protocol names them.
  const LEVELS: Record<string, string> = {
    log: "log",
    info: "info",
    warn: "warning",
    error: "error",
    debug: "debug",
  };
  for (const [method, level] of Object.entries(LEVELS)) {
    if (typeof consoleObject[method] !== "function") continue;
    const original = replace(
      consoleObject,
      method,
      function (this: unknown, ...args: Array<unknown>) {
        log(level, args);
        return original.apply(this, args);
      },
    );
  }

  const dialog = (type: string, message: unknown, defaultValue: unknown): ShimAnswer => {
    const armed = type === "alert" ? undefined : state.armed;
    if (type !== "alert") state.armed = undefined;
    const answered = type === "alert" ? { accept: true } : (armed ?? { accept: false });
    state.dialogs.push({
      type,
      message: (message === undefined ? "" : describe(message)).slice(0, TEXT_LIMIT),
      defaultValue: (defaultValue === undefined ? "" : describe(defaultValue)).slice(0, TEXT_LIMIT),
      answered,
    });
    if (state.dialogs.length > DIALOG_LIMIT) state.dialogs.shift();
    return answered;
  };
  if (typeof host.alert === "function") {
    const original = replace(host, "alert", function (this: unknown, message?: unknown) {
      if (state.inert || state.native) return original.call(this, message);
      dialog("alert", message, undefined);
      return undefined;
    });
  }
  if (typeof host.confirm === "function") {
    const original = replace(host, "confirm", function (this: unknown, message?: unknown) {
      if (state.inert || state.native) return original.call(this, message);
      return dialog("confirm", message, undefined).accept;
    });
  }
  if (typeof host.prompt === "function") {
    const original = replace(
      host,
      "prompt",
      function (this: unknown, message?: unknown, defaultValue?: unknown) {
        if (state.inert || state.native) return original.call(this, message, defaultValue);
        const answered = dialog("prompt", message, defaultValue);
        if (!answered.accept) return null;
        return answered.promptText ?? (defaultValue === undefined ? "" : String(defaultValue));
      },
    );
  }

  const target = globalThis as unknown as Partial<EventTarget>;
  if (typeof target.addEventListener === "function") {
    const onError = (event: Event) => {
      if (state.inert) return;
      if (typeof ErrorEvent !== "undefined" && event instanceof ErrorEvent) {
        const error = event.error as unknown;
        const where = event.filename ? ` (${urlOf(event.filename)}:${event.lineno})` : "";
        log("error", [error instanceof Error ? error : `${event.message}${where}`], "exception");
        return;
      }
      // Captured, an element's failed load reaches the window too.
      const element = event.target as {
        currentSrc?: string;
        src?: string;
        href?: string;
        tagName?: string;
      } | null;
      const url = element?.currentSrc || element?.src || element?.href;
      if (typeof url !== "string" || url === "") return;
      push(state.network, {
        url: urlOf(url),
        method: "GET",
        status: null,
        failed: true,
        errorText: "The resource did not load.",
        timestamp: now(),
        resourceType: (element?.tagName ?? "").toLowerCase(),
      });
    };
    const onRejection = (event: Event) => {
      log("error", [(event as PromiseRejectionEvent).reason], "unhandledrejection");
    };
    target.addEventListener("error", onError, true);
    target.addEventListener("unhandledrejection", onRejection);
    state.undo.push(() => {
      target.removeEventListener?.("error", onError, true);
      target.removeEventListener?.("unhandledrejection", onRejection);
    });
  }

  if (typeof PerformanceObserver === "function") {
    // Timing names no method; an element's load is a GET, a beacon a POST.
    const METHODS: Record<string, string> = { fetch: "", xmlhttprequest: "", beacon: "POST" };
    const observer = new PerformanceObserver((list) => {
      if (state.inert) return;
      for (const entry of list.getEntries() as Array<PerformanceResourceTiming>) {
        if (performance.timeOrigin + entry.startTime < state.sinceMs) continue;
        const status = entry.responseStatus;
        push(state.network, {
          url: urlOf(entry.name),
          method: METHODS[entry.initiatorType] ?? "GET",
          status: typeof status === "number" && status > 0 ? status : null,
          failed: false,
          timestamp: isoAt(performance.timeOrigin + entry.startTime + entry.duration),
          resourceType: entry.initiatorType || entry.entryType,
          durationMs: Math.round(entry.duration),
        });
      }
    });
    // Buffered: what the page loaded before the shim was put in is read too.
    for (const type of ["navigation", "resource"]) {
      try {
        observer.observe({ type, buffered: true });
      } catch {
        // A browser without this kind of entry reports none.
      }
    }
    state.undo.push(() => observer.disconnect());
  }

  return { installed: true };
}

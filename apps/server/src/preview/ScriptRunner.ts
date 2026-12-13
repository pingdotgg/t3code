// oxlint-disable effecttsgo/global-timers -- a worker thread is the isolation boundary.
// oxlint-disable unicorn/require-post-message-target-origin -- a Worker's postMessage takes no target origin.
import * as Schema from "effect/Schema";
import * as NodeWorkerThreads from "node:worker_threads";

/** The script-side API; every call is an async hop back to the tab that owns the page. */
export interface ScriptPageHost {
  readonly goto: (url: string, options?: ScriptGotoOptions) => Promise<unknown>;
  readonly snapshot: (options?: ScriptSnapshotOptions) => Promise<unknown>;
  readonly click: (target: ScriptTarget, options?: ScriptClickOptions) => Promise<unknown>;
  readonly fill: (
    target: ScriptTarget,
    text: string,
    options?: ScriptClickOptions,
  ) => Promise<unknown>;
  readonly press: (key: string, modifiers?: ReadonlyArray<string>) => Promise<unknown>;
  readonly select: (target: ScriptTarget, values: ReadonlyArray<string>) => Promise<unknown>;
  readonly scroll: (options: ScriptScrollOptions) => Promise<unknown>;
  readonly waitFor: (options: ScriptWaitForOptions) => Promise<unknown>;
  readonly eval: (expression: string) => Promise<unknown>;
  readonly handoff: (reason: string, kind?: string) => Promise<unknown>;
}

export interface ScriptGotoOptions {
  readonly readiness?: "load" | "domContentLoaded" | "none" | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface ScriptSnapshotOptions {
  readonly scope?: "viewport" | "full" | "subtree" | undefined;
  readonly rootLocator?: string | undefined;
  readonly interactiveOnly?: boolean | undefined;
  readonly diff?: boolean | undefined;
  readonly includeVisibleText?: boolean | undefined;
}

export interface ScriptTarget {
  readonly locator?: string | undefined;
  readonly selector?: string | undefined;
  readonly x?: number | undefined;
  readonly y?: number | undefined;
}

export interface ScriptClickOptions {
  readonly button?: "left" | "right" | "middle" | undefined;
  readonly clickCount?: number | undefined;
  readonly clear?: boolean | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface ScriptScrollOptions {
  readonly deltaX?: number | undefined;
  readonly deltaY?: number | undefined;
  readonly locator?: string | undefined;
  readonly selector?: string | undefined;
}

export interface ScriptWaitForOptions {
  readonly locator?: string | undefined;
  readonly selector?: string | undefined;
  readonly text?: string | undefined;
  readonly urlIncludes?: string | undefined;
  readonly timeoutMs?: number | undefined;
}

export interface ScriptRunResult {
  readonly value: unknown;
  readonly logs: ReadonlyArray<string>;
}

export interface RunScriptInput {
  readonly script: string;
  readonly host: ScriptPageHost;
  readonly timeoutMs?: number | undefined;
  /** Fires on tab takeover or close; the worker is killed at once and nothing more is dispatched. */
  readonly signal?: AbortSignal | undefined;
}

const DEFAULT_TIMEOUT_MS = 30_000;
const SCRIPT_TIMEOUT_MAX_MS = 120_000;
const MAX_RESULT_BYTES = 32 * 1024;
const MAX_LOG_LINES = 100;

export class PreviewAutomationTimeoutError extends Schema.TaggedError<
  PreviewAutomationTimeoutError,
  { readonly brand: unique symbol }
>()("PreviewAutomationTimeoutError", { timeoutMs: Schema.Int }) {
  override get message(): string {
    return `The preview script did not finish within ${this.timeoutMs}ms and was stopped.`;
  }
}

export class PreviewScriptAbortedError extends Schema.TaggedError<
  PreviewScriptAbortedError,
  { readonly brand: unique symbol }
>()("PreviewScriptAbortedError", { cause: Schema.optional(Schema.Defect()) }) {
  override get message(): string {
    return "The preview script stopped because browser control changed.";
  }
}

export class PreviewScriptExecutionError extends Schema.TaggedError<
  PreviewScriptExecutionError,
  { readonly brand: unique symbol }
>()("PreviewScriptExecutionError", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

/**
 * Runs in an inline worker. The script is compiled in a fresh `vm` context holding only a
 * `console`, so `require`, `process`, and module closures are absent; `page` and `log` are its
 * only arguments. Isolation is the worker thread, not the vm context: an escaped host function
 * can still reach the worker's own globals, which hold no server state.
 */
const WORKER_SOURCE = String.raw`
const { parentPort, workerData } = require("node:worker_threads");
const vm = require("node:vm");
const pending = new Map();
let sequence = 0;
const callHost = (method) => (...args) =>
  new Promise((resolve, reject) => {
    const id = ++sequence;
    pending.set(id, { resolve, reject });
    parentPort.postMessage({ type: "call", id, method, args });
  });
parentPort.on("message", (message) => {
  if (!message || message.type !== "reply") return;
  const entry = pending.get(message.id);
  if (!entry) return;
  pending.delete(message.id);
  if (message.ok) entry.resolve(message.value);
  else entry.reject(new Error(String(message.error)));
});
const logs = [];
const format = (value) => {
  if (typeof value === "string") return value.slice(0, 2000);
  try {
    const text = JSON.stringify(value);
    return (text === undefined ? String(value) : text).slice(0, 2000);
  } catch {
    return String(value).slice(0, 2000);
  }
};
const log = (...args) => {
  if (logs.length >= 100) return;
  logs.push(args.map(format).join(" ").slice(0, 4000));
};
const page = Object.freeze({
  goto: callHost("goto"),
  snapshot: callHost("snapshot"),
  click: callHost("click"),
  fill: callHost("fill"),
  press: callHost("press"),
  select: callHost("select"),
  scroll: callHost("scroll"),
  waitFor: callHost("waitFor"),
  eval: callHost("eval"),
  handoff: callHost("handoff"),
});
let run;
try {
  run = vm.runInNewContext(
    "(async (page, log) => {\n" + workerData.script + "\n})",
    { console: Object.freeze({ log, warn: log, error: log, info: log, debug: log }) },
    { filename: "preview-run.js" },
  );
} catch (error) {
  parentPort.postMessage({ type: "error", message: String((error && error.message) || error) });
}
if (run) {
  Promise.resolve()
    .then(() => run(page, log))
    .then(
      (value) => {
        let safe;
        try {
          safe = JSON.parse(JSON.stringify(value === undefined ? null : value));
        } catch {
          safe = {
            truncated: true,
            note: "The script returned a value that is not JSON-serializable.",
          };
        }
        parentPort.postMessage({ type: "done", value: safe, logs });
      },
      (error) =>
        parentPort.postMessage({
          type: "error",
          message: String((error && error.message) || error),
          logs,
        }),
    );
}
`;

const encodedSize = (value: unknown) => Buffer.byteLength(JSON.stringify(value) ?? "null", "utf8");

/** Deterministically trims logs first, then the value, to the result budget. */
const boundResult = (value: unknown, logs: ReadonlyArray<string>): ScriptRunResult => {
  const note = `Result exceeded ${MAX_RESULT_BYTES} bytes; output was truncated.`;
  const kept = logs.slice(-MAX_LOG_LINES).map((line) => line.slice(0, 4_000));
  if (encodedSize({ value, logs: kept }) <= MAX_RESULT_BYTES) return { value, logs: kept };
  while (kept.length > 0) {
    kept.shift();
    if (encodedSize({ value, logs: kept }) <= MAX_RESULT_BYTES) return { value, logs: kept };
  }
  const text = JSON.stringify(value) ?? "null";
  let low = 0;
  let high = text.length;
  const fits = (length: number) =>
    encodedSize({
      value: { truncated: true, note, preview: text.slice(0, length) },
      logs: [note],
    }) <= MAX_RESULT_BYTES;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fits(middle)) low = middle;
    else high = middle - 1;
  }
  return {
    value: { truncated: true, note, preview: text.slice(0, low) },
    logs: [note],
  };
};

const hostMethods: ReadonlySet<string> = new Set([
  "goto",
  "snapshot",
  "click",
  "fill",
  "press",
  "select",
  "scroll",
  "waitFor",
  "eval",
  "handoff",
]);

const isHostMethod = (value: unknown): value is keyof ScriptPageHost =>
  typeof value === "string" && hostMethods.has(value);

export const runScript = (input: RunScriptInput): Promise<ScriptRunResult> => {
  const timeoutMs = Math.min(
    SCRIPT_TIMEOUT_MAX_MS,
    Math.max(1, input.timeoutMs ?? DEFAULT_TIMEOUT_MS),
  );
  return new Promise<ScriptRunResult>((resolve, reject) => {
    const worker = new NodeWorkerThreads.Worker(WORKER_SOURCE, {
      eval: true,
      workerData: { script: input.script },
      stdout: false,
      stderr: false,
    });
    let settled = false;
    const timer = setTimeout(() => {
      fail(new PreviewAutomationTimeoutError({ timeoutMs }));
    }, timeoutMs);
    const onAbort = () => fail(new PreviewScriptAbortedError());
    const cleanup = () => {
      clearTimeout(timer);
      input.signal?.removeEventListener("abort", onAbort);
      void worker.terminate().catch(() => {});
    };
    const fail = (error: unknown) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(error);
    };
    const succeed = (result: ScriptRunResult) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(result);
    };
    if (input.signal?.aborted) {
      fail(new PreviewScriptAbortedError());
      return;
    }
    input.signal?.addEventListener("abort", onAbort, { once: true });
    worker.on("message", (message: unknown) => {
      // After an abort or timeout the worker is being killed; dispatch nothing more.
      if (settled) return;
      if (typeof message !== "object" || message === null) return;
      const event = message as {
        readonly type?: unknown;
        readonly id?: unknown;
        readonly method?: unknown;
        readonly args?: unknown;
        readonly value?: unknown;
        readonly logs?: unknown;
        readonly message?: unknown;
        readonly ok?: unknown;
        readonly error?: unknown;
      };
      if (event.type === "call") {
        if (!isHostMethod(event.method)) {
          worker.postMessage({
            type: "reply",
            id: event.id,
            ok: false,
            error: "Unknown page method.",
          });
          return;
        }
        const method = input.host[event.method] as (
          ...args: ReadonlyArray<unknown>
        ) => Promise<unknown>;
        const args = Array.isArray(event.args) ? event.args : [];
        const reply = (message: unknown) => {
          // A reply can arrive after an abort terminated the worker; dropping it is correct.
          if (settled) return;
          try {
            worker.postMessage(message);
          } catch {
            try {
              worker.postMessage({
                type: "reply",
                id: event.id,
                ok: false,
                error: "The page returned a value the script cannot receive.",
              });
            } catch {
              // The worker is gone; the run has already settled.
            }
          }
        };
        Promise.resolve()
          .then(() => method(...args))
          .then(
            (value) => reply({ type: "reply", id: event.id, ok: true, value }),
            (cause: unknown) =>
              reply({
                type: "reply",
                id: event.id,
                ok: false,
                error: cause instanceof Error ? cause.message : String(cause),
              }),
          );
        return;
      }
      if (event.type === "done") {
        const logs = Array.isArray(event.logs)
          ? event.logs.filter((line): line is string => typeof line === "string")
          : [];
        succeed(boundResult(event.value ?? null, logs));
        return;
      }
      if (event.type === "error") {
        fail(
          new PreviewScriptExecutionError({
            message:
              typeof event.message === "string" ? event.message.slice(0, 4_000) : "Script failed.",
          }),
        );
      }
    });
    worker.on("error", (cause) =>
      fail(new PreviewScriptExecutionError({ message: cause.message, cause })),
    );
    worker.on("exit", (code) => {
      // A settled worker is one we terminated ourselves.
      if (!settled) {
        fail(
          new PreviewScriptExecutionError({
            message: `The preview script worker stopped unexpectedly (exit ${code}).`,
          }),
        );
      }
    });
  });
};

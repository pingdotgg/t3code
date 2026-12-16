// oxlint-disable effecttsgo/global-timers, effecttsgo/node-builtin-import -- a locked-down child process is the isolation boundary.
import * as Schema from "effect/Schema";
import * as NodeChildProcess from "node:child_process";
import * as NodeSea from "node:sea";
import * as HostProcess from "@t3tools/shared/HostProcess";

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
  /** Fires on tab takeover or close; the script process is killed at once and nothing more is dispatched. */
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

// A `--permission` child process with string codegen disabled runs the script in a bare `vm`
// context; the script arrives over stdin so argv has no size limit.
const RUNNER_SOURCE = String.raw`
"use strict";
const processRef = process;
const stdin = processRef.stdin;
const stdout = processRef.stdout;
const nodeVm = require("node:vm");
const pending = new Map();
let sequence = 0;
let started = false;
const send = (message) => {
  try {
    stdout.write(JSON.stringify(message) + "\n");
  } catch {
    // The parent closed the pipe; there is nobody left to tell.
  }
};
const callHost = (method) => (...args) =>
  new Promise((resolve, reject) => {
    const id = ++sequence;
    pending.set(id, { resolve, reject });
    send({ type: "call", id, method, args });
  });
const neutralize = (target, key) => {
  try {
    delete target[key];
  } catch {}
  try {
    if (target[key] !== undefined) {
      Object.defineProperty(target, key, {
        value: undefined,
        configurable: false,
        writable: false,
      });
    }
  } catch {}
};
neutralize(processRef, "getBuiltinModule");
neutralize(processRef, "binding");
neutralize(processRef, "_linkedBinding");
neutralize(globalThis, "fetch");
neutralize(globalThis, "WebSocket");

const start = (script) => {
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
    const context = nodeVm.createContext(
      { console: Object.freeze({ log, warn: log, error: log, info: log, debug: log }) },
      { codeGeneration: { strings: false, wasm: false } },
    );
    run = nodeVm.runInContext("(async (page, log) => {\n" + script + "\n})", context, {
      filename: "preview-run.js",
    });
  } catch (error) {
    send({ type: "error", message: String((error && error.message) || error) });
    return;
  }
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
        send({ type: "done", value: safe, logs });
      },
      (error) =>
        send({
          type: "error",
          message: String((error && error.message) || error),
          logs,
        }),
    );
};

let input = "";
const handleLine = (line) => {
  if (line.length === 0) return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (!message || typeof message !== "object") return;
  if (message.type === "start" && !started) {
    started = true;
    start(typeof message.script === "string" ? message.script : "");
    return;
  }
  if (message.type === "reply") {
    const entry = pending.get(message.id);
    if (!entry) return;
    pending.delete(message.id);
    if (message.ok) entry.resolve(message.value);
    else entry.reject(new Error(String(message.error)));
  }
};
stdin.setEncoding("utf8");
stdin.on("data", (chunk) => {
  input += chunk;
  let newline = input.indexOf("\n");
  while (newline !== -1) {
    const line = input.slice(0, newline);
    input = input.slice(newline + 1);
    handleLine(line);
    newline = input.indexOf("\n");
  }
});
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

interface WritablePipe {
  write(chunk: string): unknown;
}

const writeLine = (sink: WritablePipe | null, message: unknown): void => {
  if (sink === null) return;
  try {
    sink.write(`${JSON.stringify(message)}\n`);
  } catch {
    // The pipe closed; the exit/timeout path settles the run.
  }
};

export const runScript = (input: RunScriptInput): Promise<ScriptRunResult> => {
  const timeoutMs = Math.min(
    SCRIPT_TIMEOUT_MAX_MS,
    Math.max(1, input.timeoutMs ?? DEFAULT_TIMEOUT_MS),
  );
  return new Promise<ScriptRunResult>((resolve, reject) => {
    if (input.signal?.aborted) {
      reject(new PreviewScriptAbortedError());
      return;
    }
    const isSea = NodeSea.isSea();
    const child = NodeChildProcess.spawn(
      process.execPath,
      isSea
        ? ["__preview-script-runner"]
        : ["--permission", "--disallow-code-generation-from-strings", "-e", RUNNER_SOURCE],
      {
        env: isSea
          ? { NODE_OPTIONS: "--permission --disallow-code-generation-from-strings" }
          : {
              ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: "1" } : {}),
              ...(HostProcess.Platform.defaultValue() === "win32" &&
              process.env.SystemRoot !== undefined
                ? { SystemRoot: process.env.SystemRoot }
                : {}),
            },
        stdio: ["pipe", "pipe", "pipe"],
      },
    );
    let settled = false;
    const timer = setTimeout(() => {
      fail(new PreviewAutomationTimeoutError({ timeoutMs }));
    }, timeoutMs);
    const onAbort = () => fail(new PreviewScriptAbortedError());
    const cleanup = () => {
      clearTimeout(timer);
      input.signal?.removeEventListener("abort", onAbort);
      try {
        child.stdin?.destroy();
      } catch {
        // Already closed.
      }
      try {
        child.kill("SIGKILL");
      } catch {
        // Already exited.
      }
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
    input.signal?.addEventListener("abort", onAbort, { once: true });

    // EPIPE is expected when the child is killed between a reply write and the pipe close.
    child.stdin?.on("error", () => {});
    child.stderr?.resume();
    writeLine(child.stdin, { type: "start", script: input.script });

    const handleMessage = (raw: unknown) => {
      if (typeof raw !== "object" || raw === null) return;
      const event = raw as {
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
          writeLine(child.stdin, {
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
          // A reply can arrive after an abort killed the child; dropping it is correct.
          if (settled) return;
          try {
            writeLine(child.stdin, message);
          } catch {
            // The child is gone; the run has already settled.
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
    };

    let pendingOutput = "";
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      pendingOutput += chunk;
      let newline = pendingOutput.indexOf("\n");
      while (newline !== -1) {
        const line = pendingOutput.slice(0, newline);
        pendingOutput = pendingOutput.slice(newline + 1);
        if (line.length > 0) {
          let parsed: unknown;
          try {
            parsed = JSON.parse(line);
          } catch {
            parsed = undefined;
          }
          // After an abort or timeout the child is being killed; dispatch nothing more.
          if (!settled && parsed !== undefined) handleMessage(parsed);
        }
        newline = pendingOutput.indexOf("\n");
      }
    });
    child.on("error", (cause) =>
      fail(new PreviewScriptExecutionError({ message: cause.message, cause })),
    );
    child.on("close", (code, signal) => {
      // A settled child is one we killed ourselves.
      if (!settled) {
        fail(
          new PreviewScriptExecutionError({
            message: `The preview script process stopped unexpectedly (exit ${code ?? signal ?? "unknown"}).`,
          }),
        );
      }
    });
  });
};

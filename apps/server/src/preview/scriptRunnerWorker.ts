import * as NodeVM from "node:vm";

interface PendingEntry {
  readonly resolve: (value: unknown) => void;
  readonly reject: (reason: Error) => void;
}

const errorMessage = (error: unknown): string => {
  const message =
    typeof error === "object" && error !== null
      ? (error as { readonly message?: unknown }).message
      : undefined;
  return String(message || error);
};

/**
 * Runs inside a `--permission` child process with string code generation disabled. The script
 * arrives over stdin so argv has no size limit; only NDJSON control messages leave stdout.
 */
export function runPreviewScriptWorker(): void {
  const processRef = process;
  const stdin = processRef.stdin;
  const stdout = processRef.stdout;
  const nodeVm = NodeVM;
  const pending = new Map<number, PendingEntry>();
  let sequence = 0;
  let started = false;
  const send = (message: unknown): void => {
    try {
      stdout.write(JSON.stringify(message) + "\n");
    } catch {
      // The parent closed the pipe; there is nobody left to tell.
    }
  };
  if (!(processRef as { readonly permission?: unknown }).permission) {
    send({ type: "error", message: "The preview script sandbox permission model is not active." });
    processRef.exitCode = 1;
    return;
  }
  for (const key of Object.keys(processRef.env)) delete processRef.env[key];
  const neutralize = (target: object, key: string): void => {
    const record = target as Record<string, unknown>;
    try {
      delete record[key];
    } catch {}
    try {
      if (record[key] !== undefined) {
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

  const callHost =
    (method: string) =>
    (...args: Array<unknown>): Promise<unknown> =>
      new Promise((resolve, reject) => {
        const id = ++sequence;
        pending.set(id, { resolve, reject });
        send({ type: "call", id, method, args });
      });

  const start = (script: string): void => {
    const logs: Array<string> = [];
    const format = (value: unknown): string => {
      if (typeof value === "string") return value.slice(0, 2000);
      try {
        const text = JSON.stringify(value);
        return (text === undefined ? String(value) : text).slice(0, 2000);
      } catch {
        return String(value).slice(0, 2000);
      }
    };
    const log = (...args: Array<unknown>): void => {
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
    let run: ((pageArg: unknown, logArg: (...args: Array<unknown>) => void) => unknown) | undefined;
    try {
      const context = nodeVm.createContext(
        { console: Object.freeze({ log, warn: log, error: log, info: log, debug: log }) },
        { codeGeneration: { strings: false, wasm: false } },
      );
      run = nodeVm.runInContext("(async (page, log) => {\n" + script + "\n})", context, {
        filename: "preview-run.js",
      }) as (pageArg: unknown, logArg: (...args: Array<unknown>) => void) => unknown;
    } catch (error) {
      send({ type: "error", message: errorMessage(error) });
      return;
    }
    const compiled = run;
    Promise.resolve()
      .then(() => compiled(page, log))
      .then(
        (value) => {
          let safe: unknown;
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
        (error: unknown) => send({ type: "error", message: errorMessage(error), logs }),
      );
  };

  let input = "";
  const handleLine = (line: string): void => {
    if (line.length === 0) return;
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (!message || typeof message !== "object") return;
    const record = message as {
      readonly type?: unknown;
      readonly script?: unknown;
      readonly id?: unknown;
      readonly ok?: unknown;
      readonly value?: unknown;
      readonly error?: unknown;
    };
    if (record.type === "start" && !started) {
      started = true;
      start(typeof record.script === "string" ? record.script : "");
      return;
    }
    if (record.type === "reply") {
      if (typeof record.id !== "number") return;
      const entry = pending.get(record.id);
      if (!entry) return;
      pending.delete(record.id);
      if (record.ok) entry.resolve(record.value);
      else entry.reject(new Error(String(record.error)));
    }
  };
  stdin.setEncoding("utf8");
  stdin.on("data", (chunk: string) => {
    input += chunk;
    let newline = input.indexOf("\n");
    while (newline !== -1) {
      const line = input.slice(0, newline);
      input = input.slice(newline + 1);
      handleLine(line);
      newline = input.indexOf("\n");
    }
  });
}

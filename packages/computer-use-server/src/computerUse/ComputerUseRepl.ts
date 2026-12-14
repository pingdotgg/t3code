// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-timers -- Node boundary code with no Effect platform service for it; timers outside an Effect runtime
import * as NodeChildProcess from "node:child_process";
import * as NodeSea from "node:sea";

import type { ComputerUseToolResult } from "./ComputerUseService.ts";

/** Runs one computer_* tool through the caller's session and policy checks. */
type ComputerUseReplToolCall = (
  toolName: string,
  args: Record<string, unknown>,
) => Promise<ComputerUseToolResult>;

interface ComputerUseReplImage {
  readonly data: string;
  readonly mimeType: string;
}

interface ComputerUseReplResult {
  readonly output: string;
  readonly images: ReadonlyArray<ComputerUseReplImage>;
  readonly isError: boolean;
}

interface ComputerUseReplElement {
  readonly index: number;
  readonly depth: number;
  readonly text: string;
}

const RUN_TIMEOUT_MS = 120_000;
const IDLE_TIMEOUT_MS = 10 * 60_000;
const MAX_OUTPUT_CHARS = 20_000;
const MAX_IMAGES_PER_RUN = 3;
const MAX_DIFF_CELLS = 4_000_000;

const ACTION_TOOLS = {
  click: "computer_click",
  typeText: "computer_type_text",
  pressKey: "computer_press_key",
  scroll: "computer_scroll",
  setValue: "computer_set_value",
  drag: "computer_drag",
  secondaryAction: "computer_secondary_action",
} as const;

const MATCHABLE_METHODS = new Set(["click", "scroll", "setValue", "secondaryAction"]);
const MAX_LISTED_MATCHES = 10;

const METHODS = ["listApps", "getState", "find", "screenshot", ...Object.keys(ACTION_TOOLS)];

// Model-written code runs in its own Node process under the permission model (no file system,
// child processes or workers) and reaches the desktop only through IPC calls back to this process,
// which run the normal computer_* policy. A runaway script is killed without stalling the server.
const CHILD_SOURCE = `
const vm = require("node:vm");
const pending = new Map();
let nextId = 0;
let output = [];
const call = (method, args) => new Promise((resolve, reject) => {
  const id = ++nextId;
  pending.set(id, { resolve, reject });
  process.send({ type: "call", id, method, args });
});
const format = (value) => {
  if (typeof value === "string") return value;
  try { return JSON.stringify(value, null, 2); } catch { return String(value); }
};
const print = (...values) => { output.push(values.map(format).join(" ")); };
const computer = Object.freeze(Object.fromEntries(
  ${JSON.stringify(METHODS)}.map((method) => [method, (...args) => call(method, args)]),
));
const context = vm.createContext({
  computer,
  print,
  console: { log: print, error: print },
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(Number(ms) || 0, 10000))),
});
process.on("message", async (message) => {
  if (message.type === "reply") {
    const request = pending.get(message.id);
    pending.delete(message.id);
    if (!request) return;
    if (message.error !== undefined) request.reject(new Error(message.error));
    else request.resolve(message.value);
    return;
  }
  if (message.type !== "run") return;
  output = [];
  try {
    const value = await vm.runInContext("(async () => {" + message.code + "\\n})()", context, {
      filename: "computer.js",
    });
    if (value !== undefined) print(value);
    process.send({ type: "done", id: message.id, output: output.join("\\n") });
  } catch (error) {
    const head = error && typeof error.message === "string" ? (error.name || "Error") + ": " + error.message : "Error: " + String(error);
    const frames = String(error && error.stack || "").split("\\n").filter((line) => /^\\s+at .*computer\\.js:/.test(line));
    const detail = [head, ...frames].join("\\n");
    process.send({ type: "done", id: message.id, output: output.join("\\n"), error: detail });
  }
});
process.on("disconnect", () => process.exit(0));
`;

function textOf(result: ComputerUseToolResult): string {
  return result.content
    .flatMap((item) => (item.type === "text" ? [item.text] : []))
    .join("\n")
    .trim();
}

function ensureOk(result: ComputerUseToolResult): ComputerUseToolResult {
  if (result.isError) throw new Error(textOf(result) || "Computer-use call failed.");
  return result;
}

function parseComputerUseElements(text: string): ComputerUseReplElement[] {
  const elements: ComputerUseReplElement[] = [];
  for (const line of text.split("\n")) {
    const match = /^(\t*)(\d+) (.*)$/.exec(line);
    if (match) {
      elements.push({ index: Number(match[2]), depth: match[1]!.length, text: match[3]! });
    }
  }
  return elements;
}

function matchElements(text: string, query: unknown): ComputerUseReplElement[] {
  if (typeof query === "string") {
    const needle = query.toLowerCase();
    return parseComputerUseElements(text).filter((element) =>
      element.text.toLowerCase().includes(needle),
    );
  }
  if (query instanceof RegExp) {
    return parseComputerUseElements(text).filter((element) => query.test(element.text));
  }
  throw new Error("A match needs a string or RegExp.");
}

/** Line diff of two app-state trees, as `+ added` and `- removed` lines. */
export function diffComputerUseState(previous: string, next: string): string {
  const before = previous.split("\n");
  const after = next.split("\n");
  if (before.length * after.length > MAX_DIFF_CELLS) return next;
  const lcs = Array.from({ length: before.length + 1 }, () => new Uint32Array(after.length + 1));
  for (let i = before.length - 1; i >= 0; i--) {
    for (let j = after.length - 1; j >= 0; j--) {
      lcs[i]![j] =
        before[i] === after[j]
          ? lcs[i + 1]![j + 1]! + 1
          : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
    }
  }
  const changes: string[] = [];
  let i = 0;
  let j = 0;
  while (i < before.length || j < after.length) {
    if (i < before.length && j < after.length && before[i] === after[j]) {
      i++;
      j++;
    } else if (j < after.length && (i === before.length || lcs[i]![j + 1]! >= lcs[i + 1]![j]!)) {
      changes.push(`+ ${after[j++]}`);
    } else {
      changes.push(`- ${before[i++]}`);
    }
  }
  return changes.length === 0 ? "No changes." : changes.join("\n");
}

interface RunState {
  readonly id: number;
  readonly call: ComputerUseReplToolCall;
  readonly images: ComputerUseReplImage[];
  readonly resolve: (result: ComputerUseReplResult) => void;
  readonly timer: ReturnType<typeof setTimeout>;
}

function capOutput(output: string): string {
  return output.length > MAX_OUTPUT_CHARS
    ? `${output.slice(0, MAX_OUTPUT_CHARS)}\n… output truncated at ${MAX_OUTPUT_CHARS} characters; print less.`
    : output;
}

class ReplSession {
  private readonly child: NodeChildProcess.ChildProcess;
  private readonly lastState = new Map<string, string>();
  private readonly onExit: () => void;
  private run: RunState | null = null;
  private nextRunId = 0;
  private queue: Promise<unknown> = Promise.resolve();
  private idleTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;

  constructor(onExit: () => void) {
    this.onExit = onExit;
    this.child = NodeChildProcess.spawn(process.execPath, ["--permission", "-e", CHILD_SOURCE], {
      stdio: ["ignore", "ignore", "ignore", "ipc"],
      serialization: "advanced",
      env: { ELECTRON_RUN_AS_NODE: "1" },
    });
    this.child.on("message", (message) => this.receive(message));
    this.child.on("error", () => this.close());
    this.child.on("exit", () => this.close());
  }

  execute(code: string, call: ComputerUseReplToolCall): Promise<ComputerUseReplResult> {
    const result = this.queue.then(
      () =>
        new Promise<ComputerUseReplResult>((resolve) => {
          if (this.idleTimer) clearTimeout(this.idleTimer);
          const id = ++this.nextRunId;
          const timer = setTimeout(() => {
            this.finish(id, {
              output: `The script ran longer than ${RUN_TIMEOUT_MS / 1000}s and was stopped. Saved state was reset.`,
              images: [],
              isError: true,
            });
            this.close();
          }, RUN_TIMEOUT_MS);
          this.run = { id, call, images: [], resolve, timer };
          if (this.closed || !this.child.connected) this.close();
          else this.child.send({ type: "run", id, code });
        }),
    );
    this.queue = result;
    return result;
  }

  close(): void {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.run) {
      this.finish(this.run.id, {
        output: "The script process exited. Saved state was reset.",
        images: [],
        isError: true,
      });
    }
    if (this.closed) return;
    this.closed = true;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (this.child.exitCode === null) this.child.kill();
    this.onExit();
  }

  private finish(id: number, result: ComputerUseReplResult): void {
    const run = this.run;
    if (!run || run.id !== id) return;
    clearTimeout(run.timer);
    this.run = null;
    run.resolve(result);
    if (this.closed) return;
    this.idleTimer = setTimeout(() => this.close(), IDLE_TIMEOUT_MS);
    this.idleTimer.unref();
  }

  private receive(message: unknown): void {
    if (message === null || typeof message !== "object") return;
    const data = message as Record<string, unknown>;
    const run = this.run;
    if (!run) return;
    if (data.type === "done" && data.id === run.id) {
      const output = typeof data.output === "string" ? data.output : "";
      const error = typeof data.error === "string" ? data.error : undefined;
      this.finish(run.id, {
        output: capOutput(error ? [output, error].filter(Boolean).join("\n") : output),
        images: run.images,
        isError: error !== undefined,
      });
      return;
    }
    if (data.type === "call" && typeof data.id === "number" && typeof data.method === "string") {
      const id = data.id;
      const args = Array.isArray(data.args) ? data.args : [];
      this.dispatch(run, data.method, args).then(
        (value) => this.reply({ type: "reply", id, value }),
        (error: unknown) =>
          this.reply({
            type: "reply",
            id,
            error: error instanceof Error ? error.message : String(error),
          }),
      );
    }
  }

  private reply(message: Record<string, unknown>): void {
    if (this.child.connected) this.child.send(message);
  }

  private async readState(run: RunState, app: unknown) {
    if (typeof app !== "string" || app.length === 0) throw new Error("Pass an app name.");
    const text = textOf(ensureOk(await run.call("computer_get_app_state", { app })));
    const previous = this.lastState.get(app);
    this.lastState.set(app, text);
    return { app, text, previous };
  }

  // Resolved from a fresh read right before acting: earlier indexes go stale as the app changes.
  private async resolveMatch(run: RunState, app: unknown, match: unknown): Promise<number> {
    const { text } = await this.readState(run, app);
    const matches = matchElements(text, match);
    if (matches.length === 1) return matches[0]!.index;
    if (matches.length === 0)
      throw new Error(`No element in ${String(app)} matches ${String(match)}.`);
    const listed = matches
      .slice(0, MAX_LISTED_MATCHES)
      .map((element) => `${element.index} ${element.text}`);
    if (matches.length > MAX_LISTED_MATCHES) {
      listed.push(`… and ${matches.length - MAX_LISTED_MATCHES} more`);
    }
    throw new Error(
      `${matches.length} elements in ${String(app)} match ${String(match)}; make the match specific enough for one:\n${listed.join("\n")}`,
    );
  }

  private async dispatch(run: RunState, method: string, args: unknown[]): Promise<unknown> {
    switch (method) {
      case "listApps":
        return textOf(ensureOk(await run.call("computer_list_apps", {})));
      case "getState": {
        const options = (args[1] ?? {}) as { readonly diff?: unknown };
        const { app, text, previous } = await this.readState(run, args[0]);
        return {
          app,
          text:
            options.diff === true && previous !== undefined
              ? diffComputerUseState(previous, text)
              : text,
          elements: parseComputerUseElements(text),
        };
      }
      case "find": {
        const { text } = await this.readState(run, args[0]);
        return matchElements(text, args[1]);
      }
      case "screenshot": {
        const result = ensureOk(await run.call("computer_screenshot", { app: args[0] }));
        const image = result.content.find((item) => item.type === "image");
        if (!image || image.type !== "image") throw new Error("No screenshot was returned.");
        if (run.images.length >= MAX_IMAGES_PER_RUN) {
          return `Not attached: at most ${MAX_IMAGES_PER_RUN} screenshots per call.`;
        }
        run.images.push({ data: image.data, mimeType: image.mimeType });
        return "Screenshot attached to this call's result.";
      }
      default: {
        const toolName = ACTION_TOOLS[method as keyof typeof ACTION_TOOLS];
        const input = args[0];
        if (!toolName) throw new Error(`Unknown computer method: ${method}.`);
        if (input === null || typeof input !== "object" || Array.isArray(input)) {
          throw new Error(`computer.${method} takes one object argument.`);
        }
        const { match, ...target } = input as Record<string, unknown>;
        if (match !== undefined) {
          if (!MATCHABLE_METHODS.has(method)) {
            throw new Error(`computer.${method} does not take match.`);
          }
          if (target.elementIndex !== undefined) {
            throw new Error("Pass match or elementIndex, not both.");
          }
          target.elementIndex = await this.resolveMatch(run, target.app, match);
        }
        ensureOk(await run.call(toolName, target));
        return undefined;
      }
    }
  }
}

/** One persistent script process per thread; each idles out after ten minutes. */
export function createComputerUseRepl() {
  const sessions = new Map<string, ReplSession>();
  return {
    run: async (input: {
      readonly sessionKey: string;
      readonly code: string;
      readonly call: ComputerUseReplToolCall;
    }): Promise<ComputerUseReplResult> => {
      if (NodeSea.isSea()) {
        return {
          output:
            "Computer-use scripts need the desktop app or a Node host; use the computer_* tools.",
          images: [],
          isError: true,
        };
      }
      let session = sessions.get(input.sessionKey);
      if (!session) {
        const created: ReplSession = new ReplSession(() => {
          if (sessions.get(input.sessionKey) === created) sessions.delete(input.sessionKey);
        });
        sessions.set(input.sessionKey, created);
        session = created;
      }
      return session.execute(input.code, input.call);
    },
    closeAll: () => {
      for (const session of sessions.values()) session.close();
    },
  };
}

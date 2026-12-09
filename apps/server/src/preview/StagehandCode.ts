// @effect-diagnostics nodeBuiltinImport:off -- Runs guest JavaScript in a bounded WASM interpreter on a worker thread.
import * as NodeModule from "node:module";
import * as NodeWorkerThreads from "node:worker_threads";
import { normalizePreviewUrl } from "@t3tools/shared/preview";
import {
  browserLocatorTransforms,
  browserOperations,
  browserQueries,
  stagehandCodeWorker,
} from "./StagehandCodeWorker.ts";

const requireFromServer = NodeModule.createRequire(import.meta.url);
const MAX_RESULT_BYTES = 128 * 1024;

const queries: ReadonlySet<string> = new Set(browserQueries);
const locatorSteps: ReadonlySet<string> = new Set(browserLocatorTransforms);
const operations = {
  page: new Set(browserOperations.page),
  locator: new Set(browserOperations.locator),
  keyboard: new Set(browserOperations.keyboard),
  mouse: new Set(browserOperations.mouse),
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function objectArgument(value: Record<string, unknown>, depth: number): string {
  return `{${Object.entries(value)
    .map(([key, item]) => `[${JSON.stringify(key)}]:${argument(item, depth + 1)}`)
    .join(",")}}`;
}

// The bridge accepts JSON data only. Regex arguments are reconstructed from quoted strings.
function argument(value: unknown, depth = 0): string {
  if (depth > 16) throw new Error("Browser argument is too deeply nested.");
  if (Array.isArray(value)) return `[${value.map((item) => argument(item, depth + 1)).join(",")}]`;
  if (!isRecord(value)) return JSON.stringify(value) ?? "null";
  if (Object.keys(value).length === 1 && value["$t3BrowserUndefined"] === true) {
    return "undefined";
  }
  const escaped = value["$t3BrowserObject"];
  if (Object.keys(value).length === 1 && isRecord(escaped)) return objectArgument(escaped, depth);
  const pattern = value["$t3BrowserPattern"];
  if (Object.keys(value).length === 1 && Array.isArray(pattern)) {
    const [source, flags] = pattern;
    if (
      pattern.length !== 2 ||
      typeof source !== "string" ||
      source.length > 1024 ||
      typeof flags !== "string" ||
      !/^[dgimsuvy]{0,8}$/.test(flags)
    ) {
      throw new Error("Invalid browser regular expression.");
    }
    const regex = new RegExp(source, flags);
    return `new RegExp(${JSON.stringify(regex.source)},${JSON.stringify(regex.flags)})`;
  }
  return objectArgument(value, depth);
}

const call = (name: string, args: unknown[]) =>
  `.${name}(${args.map((item) => argument(item)).join(",")})`;

function trustedSnippet(payload: string): string {
  const command: unknown = JSON.parse(payload);
  if (!isRecord(command)) throw new Error("Invalid browser command.");
  const { scope, name, args, steps } = command;
  if (
    (scope !== "page" && scope !== "locator" && scope !== "keyboard" && scope !== "mouse") ||
    typeof name !== "string" ||
    !operations[scope]?.has(name) ||
    !Array.isArray(args) ||
    args.length > 5 ||
    !Array.isArray(steps) ||
    steps.length > 16
  ) {
    throw new Error("Unsupported browser operation.");
  }

  let target = scope === "keyboard" || scope === "mouse" ? `page.${scope}` : "page";
  if (scope === "locator") {
    for (const [index, step] of steps.entries()) {
      if (
        !isRecord(step) ||
        typeof step["name"] !== "string" ||
        !(index === 0 ? queries : locatorSteps).has(step["name"]) ||
        !Array.isArray(step["args"]) ||
        step["args"].length > 3
      ) {
        throw new Error("Invalid browser locator.");
      }
      const options: unknown = step["args"][0];
      if (
        step["name"] === "filter" &&
        isRecord(options) &&
        ("has" in options || "hasNot" in options)
      ) {
        throw new Error(
          "Browser locator filters with has or hasNot are unsupported. Use hasText, hasNotText, or a more specific selector.",
        );
      }
      target += call(step["name"], step["args"]);
    }
    if (!steps.length) throw new Error("A browser locator requires a selector.");
  } else if (steps.length) {
    throw new Error("Unexpected browser locator.");
  }

  if (scope === "locator" && (name === "evaluate" || name === "evaluateAll")) {
    const [source, input, options] = args;
    if (typeof source !== "string" || !source.trim()) {
      throw new Error(`locator.${name} expects a browser function.`);
    }
    const payload = argument({ source, input });
    // Stagehand serializes this fixed callback to the renderer. Guest source stays data until then.
    return `const value = await ${target}.${name}((element, data) => {
      const callback = (0, eval)("(" + data.source + ")");
      return callback(element, data.input);
    }, ${payload}, ${argument(options)});
    return {value, url:page.url()};`;
  }

  if (scope === "page" && name === "evaluate") {
    const [callback, source, input] = args;
    if (typeof callback !== "boolean" || typeof source !== "string" || !source.trim()) {
      throw new Error("page.evaluate expects a browser expression or function.");
    }
    const expression = callback ? `(${source})(${argument(input)})` : source;
    // Stagehand receives the expression as a string and evaluates it in the webpage.
    return `const value = await page.evaluate(${JSON.stringify(expression)}); return {value, url:page.url()};`;
  }

  if (scope === "mouse" && name === "wheel") {
    const [dx, dy, x, y] = args;
    return `await page.mouse${call("move", [x, y])}; await page.mouse${call("wheel", [dx, dy])};
    return {url:page.url()};`;
  }

  if (scope === "page" && name === "goto") {
    const url = args[0];
    if (typeof url !== "string") throw new Error("page.goto expects a URL.");
    args[0] = normalizePreviewUrl(url);
    args[1] = { waitUntil: "domcontentloaded", ...(isRecord(args[1]) ? args[1] : {}) };
  }
  if (scope === "page" && ["goto", "reload", "goBack", "goForward"].includes(name)) {
    return `const response = await ${target}${call(name, args)};
      const value = response ? {
        status: response.status(), statusText: response.statusText(), url: response.url(),
      } : null;
      return {value, url:page.url()};`;
  }
  return `const value = await ${target}${call(name, args)}; return {value, url:page.url()};`;
}

export async function runStagehandCode(
  code: string,
  options: {
    signal: AbortSignal;
    url: string;
    dispatch: (trustedCode: string) => Promise<unknown>;
  },
): Promise<unknown> {
  const { signal, url, dispatch } = options;
  signal.throwIfAborted();
  const worker = new NodeWorkerThreads.Worker(stagehandCodeWorker, {
    eval: true,
    execArgv: [],
    workerData: {
      code,
      url,
      core: requireFromServer.resolve("quickjs-emscripten-core"),
      variant: requireFromServer.resolve("@jitl/quickjs-wasmfile-release-sync"),
    },
  });
  const result = Promise.withResolvers<unknown>();
  let finished = false;
  const pending = new Set<Promise<void>>();
  const abort = () => result.reject(signal.reason);
  signal.addEventListener("abort", abort, { once: true });
  const send = (message: { id: number; response: string } | { id: number; error: string }) => {
    if (signal.aborted || finished) return;
    // oxlint-disable-next-line unicorn/require-post-message-target-origin -- Node worker messages have no origin.
    worker.postMessage(message);
  };
  const reply = async (id: number, payload: string) => {
    try {
      signal.throwIfAborted();
      const value = await dispatch(trustedSnippet(payload));
      const response = JSON.stringify(value);
      if (response === undefined || Buffer.byteLength(response) > MAX_RESULT_BYTES) {
        throw new Error("Return less browser command data (128 KiB limit).");
      }
      send({ id, response });
    } catch (error) {
      send({
        id,
        error: (error instanceof Error ? error.message : String(error)).slice(0, 2000),
      });
    }
  };

  worker.on("message", (message: unknown) => {
    if (!isRecord(message) || finished) return;
    if (
      message["type"] === "call" &&
      typeof message["id"] === "number" &&
      typeof message["payload"] === "string"
    ) {
      const run = reply(message["id"], message["payload"]);
      pending.add(run);
      void run.then(
        () => pending.delete(run),
        (error: unknown) => result.reject(error),
      );
    } else if (message["type"] === "result" || message["type"] === "error") {
      finished = true;
      void Promise.all(pending)
        .then(() => {
          if (message["type"] === "error") {
            throw new Error(String(message["message"]));
          }
          result.resolve(JSON.parse(String(message["result"])));
        })
        .catch(result.reject);
    }
  });
  worker.once("error", result.reject);
  worker.once("exit", () => {
    if (!finished) result.reject(new Error("The browser code worker exited."));
  });
  if (signal.aborted) abort();
  try {
    return await result.promise;
  } finally {
    finished = true;
    signal.removeEventListener("abort", abort);
    await worker.terminate();
    // Wait for a command that already entered Chrome before lifting a dialog guard.
    await Promise.allSettled(pending);
  }
}

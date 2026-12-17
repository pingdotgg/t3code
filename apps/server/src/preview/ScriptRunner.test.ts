// oxlint-disable effecttsgo/global-timers, effecttsgo/node-builtin-import -- real abort latency, event-loop liveness and the SEA worker entry are what these tests prove.
import * as NodeChildProcess from "node:child_process";
import * as NodeURL from "node:url";
import { describe, expect, it } from "vite-plus/test";

import {
  PreviewAutomationTimeoutError,
  PreviewScriptAbortedError,
  PreviewScriptExecutionError,
  runScript,
  type ScriptPageHost,
} from "./ScriptRunner.ts";

interface WorkerMessage {
  readonly type?: unknown;
  readonly value?: unknown;
  readonly logs?: unknown;
  readonly message?: unknown;
}

const binPath = NodeURL.fileURLToPath(new URL("../bin.ts", import.meta.url));
const serverRoot = NodeURL.fileURLToPath(new URL("../../", import.meta.url));

const runWorkerProcess = (
  script: string,
  options: { readonly permission: boolean },
): Promise<{ readonly messages: ReadonlyArray<WorkerMessage>; readonly status: number | null }> =>
  new Promise((resolve, reject) => {
    const env: NodeJS.ProcessEnv = { ...process.env };
    if (options.permission) {
      env.NODE_OPTIONS = "--permission --disallow-code-generation-from-strings";
    } else {
      delete env.NODE_OPTIONS;
    }
    // Source runs read the TypeScript modules; a SEA executable loads them from the embedded blob.
    const args = options.permission
      ? [`--allow-fs-read=${serverRoot}`, binPath, "__preview-script-runner"]
      : [binPath, "__preview-script-runner"];
    const child = NodeChildProcess.spawn(process.execPath, args, {
      env,
      stdio: ["pipe", "pipe", "pipe"],
    });
    const messages: Array<WorkerMessage> = [];
    let output = "";
    let stderr = "";
    child.stdin?.on("error", () => {});
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      stderr += chunk;
    });
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      output += chunk;
      let newline = output.indexOf("\n");
      while (newline !== -1) {
        const line = output.slice(0, newline);
        output = output.slice(newline + 1);
        if (line.length > 0) messages.push(JSON.parse(line) as WorkerMessage);
        newline = output.indexOf("\n");
      }
    });
    child.on("error", reject);
    child.on("close", (code) => {
      if (stderr.length > 0 && messages.length === 0) {
        reject(new Error(`Preview script worker failed: ${stderr}`));
        return;
      }
      resolve({ messages, status: code });
    });
    child.stdin?.end(`${JSON.stringify({ type: "start", script })}\n`);
  });

const baseHost = (calls: Array<{ method: string; args: Array<unknown> }>): ScriptPageHost => {
  const record =
    <A>(method: string, value: A) =>
    async (...args: Array<unknown>): Promise<A> => {
      calls.push({ method, args });
      return value;
    };
  return {
    goto: record("goto", { url: "https://example.test/" }),
    snapshot: record("snapshot", {
      accessibilityTree: '- button "Send invite" [ref=e2]',
      isDiff: false,
    }),
    click: record("click", null),
    fill: record("fill", null),
    press: record("press", null),
    select: record("select", ["Member"]),
    scroll: record("scroll", null),
    waitFor: record("waitFor", null),
    eval: record("eval", "Ready"),
    handoff: record("handoff", { resumed: true }),
  };
};

describe("ScriptRunner", () => {
  it("runs a multi-step script and returns its value and logs", async () => {
    const calls: Array<{ method: string; args: Array<unknown> }> = [];
    const result = await runScript({
      script: `
        log("start", { step: 0 });
        await page.goto("https://example.test/");
        await page.waitFor({ text: "Ready" });
        await page.fill({ locator: "aria-ref=e1" }, "ada@example.test", { clear: true });
        await page.click({ locator: "aria-ref=e2" });
        const snapshot = await page.snapshot({ interactiveOnly: true, diff: true });
        log("done");
        return {
          submitted: snapshot.accessibilityTree.includes("Send invite"),
          steps: 5,
        };
      `,
      host: baseHost(calls),
    });

    expect(result.value).toEqual({ submitted: true, steps: 5 });
    expect(result.logs).toEqual(['start {"step":0}', "done"]);
    expect(calls.map((call) => call.method)).toEqual([
      "goto",
      "waitFor",
      "fill",
      "click",
      "snapshot",
    ]);
    expect(calls[2]?.args).toEqual([
      { locator: "aria-ref=e1" },
      "ada@example.test",
      { clear: true },
    ]);
    expect(calls[4]?.args).toEqual([{ interactiveOnly: true, diff: true }]);
  });

  it("kills the worker within 200ms of an abort and dispatches nothing after it", async () => {
    const calls: Array<{ method: string; args: Array<unknown> }> = [];
    const host = baseHost(calls);
    const controller = new AbortController();
    let abortedAt = 0;
    const script = `
      for (let step = 0; step < 5; step += 1) {
        await page.waitFor({ text: "step " + step });
        log("step " + step);
      }
      return "finished";
    `;
    const run = runScript({
      script,
      signal: controller.signal,
      host: {
        ...host,
        waitFor: async () => {
          calls.push({ method: "waitFor", args: [] });
          if (calls.length === 1) {
            setTimeout(() => {
              // oxlint-disable-next-line t3code/no-wall-clock-in-tests -- abort latency is a real-time property.
              abortedAt = performance.now();
              controller.abort();
            }, 10);
          }
          return new Promise(() => {});
        },
      },
    });

    const rejection = run.catch((cause: unknown) => cause);
    const cause = await rejection;
    expect(cause).toBeInstanceOf(PreviewScriptAbortedError);
    // oxlint-disable-next-line t3code/no-wall-clock-in-tests -- abort latency is a real-time property.
    expect(performance.now() - abortedAt).toBeLessThan(200);
    expect(calls).toHaveLength(1);
  });

  it("stops an infinite loop at the timeout without blocking the event loop", async () => {
    let ticks = 0;
    const interval = setInterval(() => {
      ticks += 1;
    }, 10);
    // oxlint-disable-next-line t3code/no-wall-clock-in-tests -- the timeout is a real-time property.
    const started = performance.now();
    try {
      const cause = await runScript({
        script: "while (true) {}",
        timeoutMs: 300,
        host: baseHost([]),
      }).catch((error: unknown) => error);
      expect(cause).toBeInstanceOf(PreviewAutomationTimeoutError);
      // oxlint-disable-next-line t3code/no-wall-clock-in-tests -- the timeout is a real-time property.
      expect(performance.now() - started).toBeLessThan(3_000);
      // The host thread kept scheduling while the worker spun.
      expect(ticks).toBeGreaterThan(3);
    } finally {
      clearInterval(interval);
    }
  });

  it("hides require, process and module from the script", async () => {
    const result = await runScript({
      script: `
        return {
          require: typeof require,
          process: typeof process,
          module: typeof module,
          exports: typeof exports,
          globalProcess: typeof globalThis.process,
          fs: (() => {
            try { return typeof require("node:fs"); } catch (error) { return "blocked"; }
          })(),
        };
      `,
      host: baseHost([]),
    });
    expect(result.value).toEqual({
      require: "undefined",
      process: "undefined",
      module: "undefined",
      exports: "undefined",
      globalProcess: "undefined",
      fs: "blocked",
    });
  });

  it("blocks host-function escapes and dynamic imports from the sandbox", async () => {
    const calls: Array<{ method: string; args: Array<unknown> }> = [];
    const result = await runScript({
      script: `
        const attempt = async (run) => {
          try {
            const value = await run();
            return { blocked: false, value: typeof value };
          } catch (error) {
            return {
              blocked: true,
              code: typeof error?.code === "string" ? error.code : null,
              name: typeof error?.name === "string" ? error.name : null,
            };
          }
        };
        return {
          pageGoto: await attempt(() => page.goto.constructor("return process")()),
          pageSnapshot: await attempt(() => page.snapshot.constructor("return process")()),
          log: await attempt(() => log.constructor("return process")()),
          consoleLog: await attempt(() => console.log.constructor("return process")()),
          importFs: await attempt(() => import("node:fs")),
          importProcess: await attempt(() => import("node:child_process")),
          globalFetch: typeof globalThis.fetch,
          globalWebSocket: typeof globalThis.WebSocket,
          getBuiltinModule: typeof process === "undefined" ? "undefined" : "exposed",
        };
      `,
      host: baseHost(calls),
    });
    const value = result.value as Record<string, unknown>;
    for (const key of [
      "pageGoto",
      "pageSnapshot",
      "log",
      "consoleLog",
      "importFs",
      "importProcess",
    ]) {
      expect(value[key]).toMatchObject({ blocked: true });
    }
    expect(value.globalFetch).toBe("undefined");
    expect(value.globalWebSocket).toBe("undefined");
    expect(value.getBuiltinModule).toBe("undefined");
    expect(JSON.stringify(result)).not.toContain("PATH");
    expect(calls).toEqual([]);
  });

  it("runs the hidden worker entry under NODE_OPTIONS permissions and blocks escapes", async () => {
    const result = await runWorkerProcess(
      `
        log("worker");
        const blocked = (() => {
          try {
            page.goto.constructor("return process")();
            return false;
          } catch {
            return true;
          }
        })();
        return { sum: 40 + 2, blocked, fetch: typeof fetch, process: typeof process };
      `,
      { permission: true },
    );
    expect(result.status).toBe(0);
    expect(result.messages).toEqual([
      {
        type: "done",
        value: { sum: 42, blocked: true, fetch: "undefined", process: "undefined" },
        logs: ["worker"],
      },
    ]);
  });

  it("fails closed in the hidden worker entry when the permission model is inactive", async () => {
    const result = await runWorkerProcess('return "ran";', { permission: false });
    expect(result.status).toBe(1);
    expect(result.messages).toEqual([
      {
        type: "error",
        message: "The preview script sandbox permission model is not active.",
      },
    ]);
  });

  it("reports the script error when the worker exits right after failing", async () => {
    const cause = await runScript({
      script: `
        Promise.resolve().then(() => {
          throw new Error("unhandled worker crash");
        });
        throw new Error("sync boom");
      `,
      host: baseHost([]),
    }).catch((error: unknown) => error);
    expect(cause).toBeInstanceOf(PreviewScriptExecutionError);
    expect((cause as PreviewScriptExecutionError).message).toContain("sync boom");
  });
});

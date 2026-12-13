// oxlint-disable effecttsgo/global-timers -- real abort latency and event-loop liveness are what these tests prove.
import { describe, expect, it } from "vite-plus/test";

import {
  PreviewAutomationTimeoutError,
  PreviewScriptAbortedError,
  runScript,
  type ScriptPageHost,
} from "./ScriptRunner.ts";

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
});

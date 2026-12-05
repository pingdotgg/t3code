import * as NodeEvents from "node:events";
import * as NodeModule from "node:module";
import * as NodeUtil from "node:util";
import { expect, it } from "@effect/vitest";

const require = NodeModule.createRequire(import.meta.url);
const providerEntry = require.resolve("@vitest/browser-playwright");
const browserEntry = NodeModule.createRequire(providerEntry).resolve("@vitest/browser");
type Debug = ((...args: unknown[]) => void) | undefined;
const { observeBrowserApi } = NodeModule.createRequire(browserEntry)(
  "./connection-diagnostics.js",
) as {
  observeBrowserApi: (
    debug: Debug,
    socket: NodeEvents.EventEmitter,
    sessionId: string,
    rpcId: string,
    type: "tester" | "orchestrator",
  ) => void;
};
const { observeBrowserPage, observeBrowserDisconnect } = NodeModule.createRequire(providerEntry)(
  "./connection-diagnostics.js",
) as {
  observeBrowserPage: (
    debug: Debug,
    page: NodeEvents.EventEmitter & { mainFrame: () => object },
    sessionId: string,
    browser: string,
  ) => void;
  observeBrowserDisconnect: (
    debug: Debug,
    browser: NodeEvents.EventEmitter,
    sessionId: string,
    browserName: string,
  ) => void;
};
const sessionId = "fb2530e8-5d4b-43e3-87df-bade7d1c8986";
const rpcId = "5151a297-9ad0-4673-a895-cb3c48e7b766";

it("correlates API connections and closes without exposing free-form reasons or query values", () => {
  const logs: string[] = [];
  const debug = (...args: unknown[]) => logs.push(NodeUtil.format(...args));
  const socket = new NodeEvents.EventEmitter();
  const secret = "https://example.test/?token=secret\npage contents";
  observeBrowserApi(debug, socket, sessionId, rpcId, "tester");
  socket.emit("close", 1006, Buffer.alloc(0));
  observeBrowserApi(debug, new NodeEvents.EventEmitter(), sessionId, sessionId, "orchestrator");
  const untrusted = new NodeEvents.EventEmitter();
  observeBrowserApi(debug, untrusted, secret, secret, "tester");
  untrusted.emit("close", 1000, Buffer.from(secret));
  expect(logs[0]).toContain(sessionId);
  expect(logs[0]).toContain(rpcId);
  expect(logs[0]).toContain("tester");
  expect(logs[1]).toContain("code: 1006");
  expect(logs[1]).toContain("reason: ''");
  expect(logs[2]).toContain("orchestrator");
  expect(logs[3]).toContain("sessionId: '[redacted]'");
  expect(logs[4]).toContain("reason: '[redacted]'");
  expect(logs[4]).toContain(`reasonBytes: ${Buffer.byteLength(secret)}`);
  expect(logs.join("\n")).not.toContain(secret);
});

it("relates page lifecycle and one browser disconnect to its sessions without reading URLs", () => {
  const logs: string[] = [];
  const debug = (...args: unknown[]) => logs.push(NodeUtil.format(...args));
  const frame = {};
  const page = Object.assign(new NodeEvents.EventEmitter(), { mainFrame: () => frame });
  const browser = new NodeEvents.EventEmitter();
  observeBrowserDisconnect(debug, browser, sessionId, "chromium");
  observeBrowserDisconnect(debug, browser, rpcId, "chromium");
  observeBrowserDisconnect(debug, browser, sessionId, "chromium");
  observeBrowserPage(debug, page, sessionId, "chromium");
  page.emit("framenavigated", {});
  expect(logs).toEqual([]);
  page.emit("framenavigated", frame);
  page.emit("crash");
  page.emit("close");
  browser.emit("disconnected");
  expect(logs).toHaveLength(4);
  expect(logs[0]).toContain("main-frame navigation");
  expect(logs[1]).toContain("page crash");
  expect(logs[2]).toContain("page close");
  expect(logs.every((line) => line.includes(sessionId))).toBe(true);
  expect(logs[3]).toContain(rpcId);
  expect(browser.listenerCount("disconnected")).toBe(1);
});

it("adds no observers when the existing debugger is disabled", () => {
  const socket = new NodeEvents.EventEmitter();
  const browser = new NodeEvents.EventEmitter();
  const page = Object.assign(new NodeEvents.EventEmitter(), { mainFrame: () => ({}) });
  observeBrowserApi(undefined, socket, sessionId, rpcId, "tester");
  observeBrowserPage(undefined, page, sessionId, "chromium");
  observeBrowserDisconnect(undefined, browser, sessionId, "chromium");
  expect([socket.eventNames(), page.eventNames(), browser.eventNames()]).toEqual([[], [], []]);
});

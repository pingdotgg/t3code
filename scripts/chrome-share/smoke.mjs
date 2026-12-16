import { parseCodexToml } from "../../apps/server/src/mcp/AgentMcpServers.ts";
import { codexAppServerArgs } from "../../apps/server/src/provider/codexLaunchArgs.ts";
import { chromium } from "playwright-core";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeReadline from "node:readline";
import * as NodePath from "node:path";
import { pack } from "./pack.mjs";
import * as NodeOS from "node:os";
import * as NodeAssert from "node:assert/strict";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeHttp from "node:http";
if (
  !process.env.T3_TEST_CHROME ||
  !process.env.DISPLAY ||
  !process.env.XAUTHORITY?.includes("xvfb-run.")
)
  throw Error("Run with a dedicated Xvfb and Chrome for Testing");
const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "t3-share-"));
const base = NodePath.join(root, "bundle");
const bridge = pack(base);
const ext = NodePath.join(base, "extension");
const { DISPLAY, XAUTHORITY, PATH, LANG } = process.env;
const env = {
  DISPLAY,
  XAUTHORITY,
  PATH,
  LANG,
  CODEX_HOME: root,
  XDG_RUNTIME_DIR: root,
  HOME: root,
  XDG_CONFIG_HOME: root,
};
const server = NodeHttp.createServer((req, res) =>
  res.end(
    "<title>Shared fixture</title><h1>Books</h1><a href='/private'>Next</a><label>Search<input value='private'></label><textarea>private</textarea><div hidden>private</div><div contenteditable>draft</div>",
  ),
);
let context, app;
try {
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const site = "http://127.0.0.1:" + server.address().port;
  NodeChildProcess.execFileSync(process.execPath, [bridge, "register", root], { env });
  NodeFS.writeFileSync(
    NodePath.join(root, "config.toml"),
    '[mcp_servers.chrome_share]\ncommand = "/usr/bin/node"\nargs = ' +
      JSON.stringify([bridge, "mcp"]) +
      '\nenv_vars=["XDG_RUNTIME_DIR"]\n',
  );
  const [entry] = parseCodexToml(NodeFS.readFileSync(NodePath.join(root, "config.toml"), "utf8"));
  NodeAssert.equal(entry.name, "chrome_share");
  NodeAssert.equal(entry.transport.type, "stdio");
  NodeAssert.deepEqual(entry.transport.args, [bridge, "mcp"]);
  NodeAssert.deepEqual(entry.dropped, []);
  NodeAssert.deepEqual(entry.valuesToEnter, []);
  console.log("PASS: T3 MCP discovery");
  app = NodeChildProcess.spawn("codex", codexAppServerArgs(""), {
    env,
    cwd: root,
    stdio: ["pipe", "pipe", "inherit"],
  });
  const lines = NodeReadline.createInterface({ input: app.stdout })[Symbol.asyncIterator]();
  let seq = 0;
  async function rpc(method, params) {
    const id = ++seq;
    app.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    for (;;) {
      const line = await lines.next();
      if (line.done) throw Error("Codex exited");
      const msg = JSON.parse(line.value);
      if (msg.id === id) {
        if (msg.error) throw Error(msg.error.message);
        return msg.result;
      }
    }
  }
  await rpc("initialize", {
    clientInfo: { name: "t3_chrome_smoke", version: "0.1.0" },
    capabilities: { experimentalApi: true },
  });
  app.stdin.write('{"jsonrpc":"2.0","method":"initialized"}\n');
  const { thread } = await rpc("thread/start", { ephemeral: true, cwd: root });
  async function tool(tool, args = {}) {
    const r = await rpc("mcpServer/tool/call", {
      threadId: thread.id,
      server: "chrome_share",
      tool,
      arguments: args,
    });
    if (r.isError) throw Error("tool failed");
    return JSON.parse(r.content[0].text);
  }
  // Only the disposable fixture can operate its side panel via messages.
  NodeFS.appendFileSync(
    NodePath.join(ext, "share.js"),
    `
chrome.runtime.onMessage.addListener((msg,sender,reply)=>{
  if(!msg.fixture || sender.id!==chrome.runtime.id)return;
  if(msg.fixture==="outline")include.click();
  if(msg.fixture==="approve")document.querySelectorAll("#requests button")[msg.index]?.click();
  if(msg.fixture==="disconnect")document.querySelector("#sessions button")?.click();
  reply({title:$("#title").textContent, count:pending.length, enabled:!!document.querySelector("#requests button:enabled"), outline:!preview.hidden, status:$("#status").textContent,empty:$("#empty").textContent, active:connected.length});
});`,
  );
  context = await chromium.launchPersistentContext(root, {
    headless: false,
    executablePath: process.env.T3_TEST_CHROME,
    env,
    ignoreDefaultArgs: ["--disable-extensions"],
    args: [
      "--disable-extensions-except=" + ext,
      "--load-extension=" + ext,
      "--disable-background-networking",
      "--disable-gpu",
      "--no-first-run",
    ],
  });
  const background = context.pages()[0];
  await background.goto(site + "/background", { waitUntil: "domcontentloaded", timeout: 90000 });
  await background.evaluate(() => {
    document.title = "Do not share";
  });
  const page = await context.newPage();
  await page.goto(site + "/secret?private=1#fragment");
  await page.bringToFront();
  await NodeTimersPromises.setTimeout(1500);
  const started = Date.now();
  const other = await tool("chrome_request_share");
  const { code } = await tool("chrome_request_share");
  const read = () => tool("chrome_read_share", { code });
  NodeAssert.equal((await read()).status, "waiting");
  console.log("PASS: Codex app-server request and unapproved read");
  const key = (...args) => NodeChildProcess.execFileSync("xdotool", args, { env });
  const pause = NodeTimersPromises.setTimeout;
  const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
  const panel = (fixture = "state", index = 0) =>
    worker.evaluate(
      async (msg) => {
        try {
          return await chrome.runtime.sendMessage(msg);
        } catch {
          return null;
        }
      },
      { fixture, index },
    );
  async function until(test) {
    let state;
    for (let i = 0; i < 80; i++) {
      state = await panel();
      if (state && test(state)) return state;
      await pause(200);
    }
    throw Error("Unexpected fixture state " + JSON.stringify(state));
  }
  const grant = async () => {
    await page.bringToFront();
    key("key", "alt+shift+y");
    await until((s) => s.enabled && s.title !== "Do not share");
  };
  await grant();
  await until((s) => s.count === 2);
  NodeAssert.equal((await read()).status, "waiting");
  await background.bringToFront();
  await until((s) => !s.enabled);
  await page.bringToFront();
  await until((s) => s.title === "Shared fixture" && s.enabled);
  console.log("PASS: panel survives tab switches and blocks ungranted tabs");
  // Keep the same rendered button through a full native list refresh.
  await pause(2300);
  await panel("approve", 1);
  await until((s) => s.status.startsWith("Shared once") && s.count === 1);
  NodeAssert.deepEqual(await read(), { origin: site, title: "Shared fixture" });
  NodeAssert.equal((await read()).status, "unknown_or_expired");
  NodeAssert.equal((await tool("chrome_read_share", { code: other.code })).status, "waiting");
  NodeAssert.ok(NodeFS.statSync(NodePath.join(root, "t3-share-tab.last-seen")).mtimeMs > 0);
  console.log("PASS: discovery, explicit choice, one-time consumption and host contact");
  const outlineRequest = await tool("chrome_request_share");
  await until((s) => s.count === 2 && s.enabled);
  await panel("outline");
  await until((s) => s.outline && s.enabled);
  await panel("approve", 1);
  await until((s) => s.count === 1 && s.enabled);
  NodeAssert.deepEqual(await tool("chrome_read_share", { code: outlineRequest.code }), {
    origin: site,
    title: "Shared fixture",
    outline: "[h1] Books\n[a] Next\n[label] Search",
  });
  console.log("PASS: optional outline excludes hidden, editable and input data");
  async function attach(outline = false) {
    const request = await tool("chrome_request_share", { live: true });
    const current = (cancel = false) => tool("chrome_read_share", { code: request.code, cancel });
    await grant();
    await until((s) => s.count === 2 && s.enabled && !s.active);
    if (outline) {
      await panel("outline");
      await until((s) => s.outline && s.enabled);
    }
    await panel("approve", 1);
    await until((s) => s.active === 1 && s.count === 1);
    const initial = await current();
    NodeAssert.equal(initial.connected, true, JSON.stringify(initial));
    NodeAssert.equal(Boolean(initial.outline), outline);
    return current;
  }
  const first = await attach();
  await page.evaluate(() => {
    document.title = "Updated";
  });
  await background.bringToFront();
  NodeAssert.deepEqual(await first(), { title: "Updated", origin: site, connected: true });
  NodeAssert.equal((await first(true)).status, "cancelled");
  NodeAssert.equal((await first()).status, "unknown_or_expired");
  console.log("PASS: fresh background reads stay pinned and T3 can revoke");
  const second = await attach(true);
  await page.evaluate(() => {
    document.querySelector("h1").textContent = "Changed";
  });
  NodeAssert.match((await second()).outline, /Changed/);
  await panel("disconnect");
  await until((s) => !s.active);
  await pause(250);
  NodeAssert.equal((await second()).status, "unknown_or_expired");
  console.log("PASS: live outline and Chrome disconnect");
  const third = await attach();
  await page.reload();
  await pause(350);
  NodeAssert.equal((await third()).status, "unknown_or_expired");
  console.log("PASS: same-origin reload revokes");
  const fourth = await attach();
  await page.goto("chrome://version/");
  await pause(350);
  NodeAssert.equal((await fourth()).status, "unknown_or_expired");
  console.log("PASS: cross-origin navigation revokes");
  await until((s) => !s.enabled && !s.active);
  NodeAssert.equal((await tool("chrome_read_share", { code: other.code })).status, "waiting");
  console.log("PASS: restricted page did not deliver");
  await page.goto(site + "/close");
  const fifth = await attach();
  await page.close();
  await pause(400);
  NodeAssert.equal((await fifth()).status, "unknown_or_expired");
  console.log("PASS: closing tab revokes");
  if (process.argv.includes("--expiry")) {
    await NodeTimersPromises.setTimeout(
      Math.max(0, started + other.expiresInSeconds * 1000 + 1500 - Date.now()),
    );
    NodeAssert.equal(
      (await tool("chrome_read_share", { code: other.code })).status,
      "unknown_or_expired",
    );
    console.log("PASS: two-minute expiration");
  }
} finally {
  await context?.close();
  app?.stdin.end();
  server.close();
  if (app && app.exitCode === null && !app.signalCode)
    await new Promise((r) => app.once("exit", r));
  NodeFS.rmSync(root, { recursive: true, force: true });
}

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
  key("key", "alt+shift+y");
  await NodeTimersPromises.setTimeout(1500);
  key("type", "000000000000");
  key("key", "Return");
  await NodeTimersPromises.setTimeout(1200);
  NodeAssert.equal((await read()).status, "waiting");
  console.log("PASS: wrong code did not deliver");
  key("key", "ctrl+a");
  key("type", "--delay", "25", code);
  key("key", "Return");
  let result;
  for (let n = 0; n < 25; n++) {
    await NodeTimersPromises.setTimeout(200);
    result = await read();
    if (!result.status) break;
  }
  NodeAssert.deepEqual(result, { origin: site, title: "Shared fixture" });
  console.log("PASS: active tab metadata only");
  NodeAssert.ok(NodeFS.statSync(NodePath.join(root, "t3-share-tab.last-seen")).mtimeMs > 0);
  console.log("PASS: Chrome contacted registered native host");
  NodeAssert.equal((await read()).status, "unknown_or_expired");
  console.log("PASS: second read rejected");
  NodeAssert.equal((await tool("chrome_read_share", { code: other.code })).status, "waiting");
  console.log("PASS: concurrent request remains unapproved");
  key("key", "Escape");
  const outlineRequest = await tool("chrome_request_share");
  key("key", "alt+shift+y");
  await NodeTimersPromises.setTimeout(1500);
  key("type", outlineRequest.code);
  key("key", "Tab", "space");
  await NodeTimersPromises.setTimeout(1800);
  key("key", "shift+Tab");
  key("key", "Return");
  let snapshot;
  for (let n = 0; n < 25; n++) {
    await NodeTimersPromises.setTimeout(200);
    snapshot = await tool("chrome_read_share", { code: outlineRequest.code });
    if (!snapshot.status) break;
  }
  NodeAssert.deepEqual(snapshot, {
    origin: site,
    title: "Shared fixture",
    outline: "[h1] Books\n[a] Next\n[label] Search",
  });
  console.log("PASS: opt-in outline excludes hidden, editable and input data");
  key("key", "Escape");
  const pause = NodeTimersPromises.setTimeout;
  async function attach(outline = false) {
    const request = await tool("chrome_request_share", { live: true });
    const current = (cancel = false) => tool("chrome_read_share", { code: request.code, cancel });
    await page.bringToFront();
    await pause(350);
    key("key", "alt+shift+y");
    await pause(1600);
    key("type", request.code);
    key("key", "Tab", "Tab", "space");
    if (outline) {
      key("key", "shift+Tab", "space");
      await pause(1600);
      key("key", "shift+Tab");
      key("key", "Return");
    } else key("key", "Tab", "Return");
    await pause(1000);
    let initial = await current();
    for (let n = 0; n < 20 && initial.status === "waiting"; n++) {
      await pause(300);
      initial = await current();
    }
    NodeAssert.equal(initial.connected, true, JSON.stringify(initial));
    NodeAssert.equal(Boolean(initial.outline), outline);
    key("key", "Escape");
    await pause(300);
    return current;
  }
  const mismatch = await tool("chrome_request_share", { live: true });
  key("key", "alt+shift+y");
  await pause(1600);
  key("type", mismatch.code);
  key("key", "Return");
  await pause(1600);
  NodeAssert.equal((await tool("chrome_read_share", { code: mismatch.code })).status, "waiting");
  await tool("chrome_read_share", { code: mismatch.code, cancel: true });
  key("key", "Escape");
  console.log("PASS: one-time approval cannot activate live mode");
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
  key("key", "alt+shift+y");
  await pause(1600);
  key("key", "Return");
  await pause(1300);
  NodeAssert.equal((await second()).status, "unknown_or_expired");
  console.log("PASS: live outline and Chrome disconnect");
  key("key", "Escape");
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
  key("key", "alt+shift+y");
  await NodeTimersPromises.setTimeout(1200);
  const restricted = await tool("chrome_request_share");
  key("type", restricted.code);
  key("key", "Return");
  await NodeTimersPromises.setTimeout(1200);
  NodeAssert.equal((await tool("chrome_read_share", { code: restricted.code })).status, "waiting");
  console.log("PASS: restricted page did not deliver");
  key("key", "Escape");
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

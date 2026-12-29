// Drives the installed app's own updater the way its Settings "Check / Download / Restart to
// update" buttons do: the renderer's window.desktopBridge IPC, reached over the DevTools protocol.
// The bytes, checksums, signature checks and install are all the shipped electron-updater's.
//   node drive-update.mjs <cdp-port> <expected-version> <state-log.jsonl>
import * as NodeFS from "node:fs";

const [cdpPort, expected, stateLog] = process.argv.slice(2);
if (!cdpPort || !expected || !stateLog) {
  console.error("usage: drive-update.mjs <cdp-port> <expected-version> <state-log.jsonl>");
  process.exit(2);
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const fail = (message) => {
  console.error(`FAIL: ${message}`);
  process.exit(1);
};
const record = (step, value) => {
  NodeFS.appendFileSync(
    stateLog,
    `${JSON.stringify({ at: new Date().toISOString(), step, value })}\n`,
  );
};

async function connect(url) {
  const socket = new WebSocket(url);
  await new Promise((resolve, reject) => {
    socket.addEventListener("open", resolve, { once: true });
    socket.addEventListener("error", () => reject(new Error(`cannot open ${url}`)), { once: true });
  });
  let nextId = 0;
  const pending = new Map();
  const closed = new Promise((resolve) =>
    socket.addEventListener("close", resolve, { once: true }),
  );
  socket.addEventListener("message", (event) => {
    const message = JSON.parse(String(event.data));
    const waiter = pending.get(message.id);
    if (!waiter) return;
    pending.delete(message.id);
    waiter(message);
  });
  const evaluate = (expression) =>
    new Promise((resolve, reject) => {
      const id = ++nextId;
      pending.set(id, (message) => {
        if (message.error) return reject(new Error(JSON.stringify(message.error)));
        const { result, exceptionDetails } = message.result;
        if (exceptionDetails) return reject(new Error(JSON.stringify(exceptionDetails)));
        resolve(result.value);
      });
      socket.send(
        JSON.stringify({
          id,
          method: "Runtime.evaluate",
          params: { expression, awaitPromise: true, returnByValue: true },
        }),
      );
    });
  return { evaluate, closed, close: () => socket.close() };
}

// 1. The packaged app must expose DevTools and a page with the desktop bridge.
let session;
const cdpDeadline = Date.now() + 180_000;
while (!session) {
  if (Date.now() > cdpDeadline) fail("no DevTools page with window.desktopBridge within 180s");
  try {
    const targets = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
    for (const target of targets.filter((t) => t.type === "page" && t.webSocketDebuggerUrl)) {
      const candidate = await connect(target.webSocketDebuggerUrl);
      const ok = await candidate
        .evaluate("typeof window.desktopBridge?.getUpdateState === 'function'")
        .catch(() => false);
      if (ok) {
        console.log(`DevTools page with desktopBridge: ${target.url}`);
        session = candidate;
        break;
      }
      candidate.close();
    }
  } catch {
    // DevTools is not listening yet.
  }
  if (!session) await sleep(2_000);
}

const bridge = (call) => session.evaluate(`window.desktopBridge.${call}`);
const state = async (step) => {
  const value = await bridge("getUpdateState()");
  record(step, value);
  return value;
};

// 2. Find the update. The app's own startup poll checks after 15s; a check also runs on request.
let current = await state("initial");
console.log(
  `running ${current.currentVersion}, updater status ${current.status}, channel ${current.channel}`,
);
if (current.status === "disabled") fail(`updater is disabled: ${current.message}`);
let lastCheck = 0;
let checkErrors = 0;
const findDeadline = Date.now() + 300_000;
while (!["available", "downloaded"].includes(current.status)) {
  if (Date.now() > findDeadline)
    fail(`no update found within 300s; last state ${JSON.stringify(current)}`);
  if (current.status === "error") {
    console.log(`updater error (${current.errorContext}): ${current.message}`);
    if (++checkErrors > 5) {
      // Whether Chromium itself (whose network stack the updater uses) reaches and trusts the feed.
      const probe = await session
        .evaluate(
          `fetch(${JSON.stringify(process.env.FEED_PROBE_URL ?? "")}, { cache: "no-store" }).then((r) => "HTTP " + r.status, (e) => "fetch failed: " + e)`,
        )
        .catch((error) => `probe failed: ${error.message}`);
      console.log(`renderer fetch of the feed: ${probe}`);
      fail(`update check keeps failing: ${current.message}`);
    }
  }
  if (["idle", "up-to-date", "error"].includes(current.status) && Date.now() - lastCheck > 20_000) {
    lastCheck = Date.now();
    const result = await bridge("checkForUpdate()");
    record("checkForUpdate", result);
    console.log(`checkForUpdate: checked=${result.checked} status=${result.state.status}`);
  }
  await sleep(3_000);
  current = await state("find");
}
const offered = current.availableVersion ?? current.downloadedVersion;
console.log(`updater offers ${offered}`);
if (offered !== expected) fail(`updater offers ${offered}, expected ${expected}`);

// 3. Download through the app's updater (sha512 checked by electron-updater).
if (current.status === "available") {
  const download = bridge("downloadUpdate()");
  const downloadDeadline = Date.now() + 900_000;
  let lastPercent = -1;
  while (current.status !== "downloaded") {
    if (Date.now() > downloadDeadline)
      fail(`download did not finish within 900s; ${JSON.stringify(current)}`);
    await sleep(5_000);
    current = await state("download");
    if (current.status === "error") fail(`download failed: ${current.message}`);
    const percent = Math.floor(current.downloadPercent ?? 0);
    if (percent >= lastPercent + 10) {
      lastPercent = percent;
      console.log(`downloading ${percent}%`);
    }
  }
  record("downloadUpdate", await download);
}
if (current.downloadedVersion !== expected) {
  fail(`downloaded ${current.downloadedVersion}, expected ${expected}`);
}
console.log(`downloaded ${current.downloadedVersion}`);

// 4. Install: the app quits into the platform installer, which ends this DevTools session.
const install = bridge(`installUpdate(${JSON.stringify(expected)})`).then(
  (result) => ({ result }),
  (error) => ({ error: String(error) }),
);
const outcome = await Promise.race([
  install,
  session.closed.then(() => ({ closed: true })),
  sleep(120_000).then(() => ({ timeout: true })),
]);
record("installUpdate", outcome);
if (outcome.timeout) fail("the app did not quit to install within 120s");
if (outcome.result && !outcome.result.accepted) {
  fail(`installUpdate was refused: ${JSON.stringify(outcome.result.state)}`);
}
console.log(`installUpdate handed off: ${JSON.stringify(outcome.closed ? "app quit" : outcome)}`);
process.exit(0);

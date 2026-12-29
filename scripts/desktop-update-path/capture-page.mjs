// Screenshots the app's page over DevTools, for runners whose screen is locked. The OS draws the
// window's own buttons, so they are not in this image; the page's layout boxes are printed instead.
//   node capture-page.mjs <cdp-port> <out.png>
import * as NodeFS from "node:fs";

const [cdpPort, outPath] = process.argv.slice(2);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

let page;
const deadline = Date.now() + 120_000;
while (!page && Date.now() < deadline) {
  try {
    const targets = await (await fetch(`http://127.0.0.1:${cdpPort}/json/list`)).json();
    page = targets.find((t) => t.type === "page" && t.url.includes("://app"));
  } catch {
    // DevTools is not listening yet.
  }
  if (!page) await sleep(2_000);
}
if (!page) {
  console.error("FAIL: no app page on DevTools within 120s");
  process.exit(1);
}

const socket = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((resolve) => socket.addEventListener("open", resolve, { once: true }));
let nextId = 0;
const send = (method, params = {}) =>
  new Promise((resolve, reject) => {
    const id = ++nextId;
    const onMessage = (event) => {
      const message = JSON.parse(String(event.data));
      if (message.id !== id) return;
      socket.removeEventListener("message", onMessage);
      if (message.error) reject(new Error(JSON.stringify(message.error)));
      else resolve(message.result);
    };
    socket.addEventListener("message", onMessage);
    socket.send(JSON.stringify({ id, method, params }));
  });

// Let the first render settle, then pass the first-run sign-in screen so the navigation shows.
await sleep(10_000);
const skipped = await send("Runtime.evaluate", {
  returnByValue: true,
  expression: `(() => {
    const skip = [...document.querySelectorAll("button, a")].find((el) => /continue without signing in/i.test(el.innerText || ""));
    if (!skip) return false;
    skip.click();
    return true;
  })()`,
});
if (skipped.result.value) {
  console.log("passed the sign-in screen with 'Continue without signing in'");
  await sleep(8_000);
}
const layout = await send("Runtime.evaluate", {
  returnByValue: true,
  expression: `(() => {
    const box = (el) => { const r = el.getBoundingClientRect(); return [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)]; };
    const labels = [...document.querySelectorAll("nav a, nav button, [role=navigation] a, [role=navigation] button")]
      .map((el) => ({ text: (el.innerText || el.getAttribute("aria-label") || "").trim(), box: box(el) }))
      .filter((item) => item.text).slice(0, 20);
    const style = getComputedStyle(document.documentElement);
    return {
      viewport: [innerWidth, innerHeight],
      railWidth: style.getPropertyValue("--hub-rail-width").trim(),
      controlsInset: style.getPropertyValue("--desktop-window-controls-inset").trim(),
      labels,
    };
  })()`,
});
console.log(`page layout: ${JSON.stringify(layout.result.value)}`);
const shot = await send("Page.captureScreenshot", { format: "png" });
NodeFS.writeFileSync(outPath, Buffer.from(shot.data, "base64"));
console.log(`page screenshot: ${outPath}`);
socket.close();
process.exit(0);

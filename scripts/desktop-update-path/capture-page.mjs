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

// Let the first render settle, then click through first-run onboarding (sign-in, then the role
// picker with its default kept) until the Threads / Ping / Bots navigation shows.
await sleep(10_000);
for (let step = 0; step < 6; step++) {
  const action = await send("Runtime.evaluate", {
    returnByValue: true,
    expression: `(() => {
      const text = (el) => (el.innerText || el.getAttribute("aria-label") || "").trim();
      const clickable = [...document.querySelectorAll("button, a, [role=button]")];
      const navShown = ["Threads", "Ping", "Bots"].every((label) => clickable.some((el) => text(el) === label));
      if (navShown) return "navigation shown";
      const next = clickable.find((el) => /^(continue without signing in|start without an agent)$/i.test(text(el))) ??
        clickable.find((el) => /^(continue|get started|skip|done|next)$/i.test(text(el)));
      if (!next) return "no onboarding button";
      next.click();
      return "clicked " + text(next);
    })()`,
  });
  console.log(`onboarding: ${action.result.value}`);
  if (!String(action.result.value).startsWith("clicked")) break;
  await sleep(6_000);
}
const layout = await send("Runtime.evaluate", {
  returnByValue: true,
  expression: `(() => {
    const box = (el) => { const r = el.getBoundingClientRect(); return [Math.round(r.x), Math.round(r.y), Math.round(r.width), Math.round(r.height)]; };
    const labels = [...document.querySelectorAll("nav a, nav button, [role=navigation] a, [role=navigation] button, aside button, aside a")]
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

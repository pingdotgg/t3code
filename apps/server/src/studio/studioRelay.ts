import type { StudioAppId } from "@t3tools/contracts/studio";

export const STUDIO_RELAY_PATH = "/api/studio/relay.js";

/**
 * Runs in a Studio app's sandboxed page: bridges canvas events and `window.<app>` calls to the Hub
 * that framed it, heard only from the parent at the `?hub=` origin. Every message carries the
 * `#studio-nonce=` the Hub gave this frame, and `hello` goes first so the Hub resets before `ready`.
 */
export const STUDIO_RELAY_SCRIPT = `(() => {
  "use strict";
  const app = document.currentScript && document.currentScript.dataset.app;
  const hub = new URLSearchParams(location.search).get("hub");
  const nonce = new URLSearchParams(location.hash.slice(1)).get("studio-nonce");
  const canvas = app && document.getElementById(app + "_canvas");
  if (!canvas || !hub || !nonce || window.parent === window) return;
  const post = (message, transfer) =>
    window.parent.postMessage({ ...message, nonce }, hub, transfer || []);
  post({ type: "studio:hello" });
  const TO_HUB = ["ready", "save", "dirty", "failed", "handoff", "signed-in"];
  const TO_APP = ["host", "open", "saved", "handoff-done", "fonts", "sign-in"];
  // The page API appears while the app starts; an app that has none says so soon after its bridge.
  let waited = 0;
  let deadline = 60000;
  canvas.addEventListener(app + ":ready", () => {
    deadline = Math.min(deadline, waited + 10000);
  });
  for (const kind of TO_HUB) {
    canvas.addEventListener(app + ":" + kind, (event) => {
      const detail = event.detail || {};
      post({ type: "studio:" + kind, detail }, detail.bytes instanceof ArrayBuffer ? [detail.bytes] : []);
    });
  }
  window.addEventListener("message", (event) => {
    if (event.source !== window.parent || event.origin !== hub) return;
    const message = event.data;
    if (!message || typeof message.type !== "string" || !message.type.startsWith("studio:")) return;
    const kind = message.type.slice(7);
    if (TO_APP.includes(kind)) {
      canvas.dispatchEvent(new CustomEvent(app + ":" + kind, { detail: message.detail }));
      return;
    }
    if (kind !== "request") return;
    const api = window[app];
    if (!api || typeof api.request !== "function") {
      post({ type: "studio:response", id: message.id, ok: false, error: "unsupported" });
      return;
    }
    Promise.resolve()
      .then(() => api.request(String(message.method), message.params || {}))
      .then(
        (result) => post({ type: "studio:response", id: message.id, ok: true, result }),
        (error) => post({ type: "studio:response", id: message.id, ok: false, error: String((error && error.message) || error) }),
      );
  });
  const watch = setInterval(() => {
    waited += 250;
    const ready = !!(window[app] && typeof window[app].request === "function");
    if (ready || waited >= deadline) {
      clearInterval(watch);
      post({ type: "studio:api", detail: { available: ready } });
    }
  }, 250);
})();
`;

/** Puts the app's canvas in page-host mode and adds the relay, which must run before the app starts. */
export function rewriteStudioIndexHtml(html: string, appId: StudioAppId): string | undefined {
  const canvas = `<canvas id="${appId}_canvas"`;
  if (!html.includes(canvas) || !html.includes("</body>")) return undefined;
  return html.replace(canvas, `${canvas} data-host="page"`).replace(
    "</body>",
    // A classic script at the end of <body> runs before Trunk's deferred module script.
    `<script src="${STUDIO_RELAY_PATH}" data-app="${appId}"></script></body>`,
  );
}

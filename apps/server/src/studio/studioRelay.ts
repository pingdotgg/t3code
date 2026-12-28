import type { StudioAppId } from "@t3tools/contracts/studio";

export const STUDIO_RELAY_PATH = "/api/studio/relay.js";

/** The most characters (keys plus values) of `localStorage` the Hub keeps for one app. */
export const STUDIO_APP_STORAGE_MAX_CHARS = 256 * 1024;
const STORAGE_WAIT_MS = 3_000;
const STORAGE_FLUSH_MS = 250;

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
  // An opaque origin has no localStorage. The Hub keeps each app's items and sends them after
  // hello; the rewritten page waits for them before the app starts. Without them in time the app
  // keeps the missing storage and says so itself, rather than losing writes to a memory copy.
  let storageInstalled = false;
  let resolveStorage;
  window.__studioStorageReady = new Promise((resolve) => {
    resolveStorage = resolve;
  });
  const storageTimer = setTimeout(() => resolveStorage(), ${STORAGE_WAIT_MS});
  const installStorage = (initial) => {
    storageInstalled = true;
    clearTimeout(storageTimer);
    const items = new Map();
    for (const [key, value] of Object.entries(initial || {})) {
      if (typeof value === "string") items.set(key, value);
    }
    const size = () => {
      let total = 0;
      for (const [key, value] of items) total += key.length + value.length;
      return total;
    };
    let flush = null;
    const changed = () => {
      if (flush !== null) return;
      flush = setTimeout(() => {
        flush = null;
        post({ type: "studio:storage-set", detail: { items: Object.fromEntries(items) } });
      }, ${STORAGE_FLUSH_MS});
    };
    const storage = {
      get length() {
        return items.size;
      },
      key: (index) => Array.from(items.keys())[index] ?? null,
      getItem: (key) => {
        const value = items.get(String(key));
        return value === undefined ? null : value;
      },
      setItem: (key, value) => {
        const name = String(key);
        const text = String(value);
        const previous = items.get(name);
        const grown = size() - (previous === undefined ? 0 : name.length + previous.length);
        if (grown + name.length + text.length > ${STUDIO_APP_STORAGE_MAX_CHARS}) {
          throw new DOMException("Studio keeps up to 256 KB of preferences per app.", "QuotaExceededError");
        }
        if (previous === text) return;
        items.set(name, text);
        changed();
      },
      removeItem: (key) => {
        if (items.delete(String(key))) changed();
      },
      clear: () => {
        if (items.size === 0) return;
        items.clear();
        changed();
      },
    };
    Object.defineProperty(window, "localStorage", { value: storage, configurable: true });
    resolveStorage();
  };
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
    if (kind === "storage") {
      if (!storageInstalled) installStorage(message.detail && message.detail.items);
      return;
    }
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

const MODULE_SCRIPT = '<script type="module">';

/** Puts the app's canvas in page-host mode and adds the relay, which must run before the app starts. */
export function rewriteStudioIndexHtml(html: string, appId: StudioAppId): string | undefined {
  const canvas = `<canvas id="${appId}_canvas"`;
  if (!html.includes(canvas) || !html.includes("</body>")) return undefined;
  return (
    html
      .replace(canvas, `${canvas} data-host="page"`)
      // Trunk's inline module starts the app; it waits for the Hub's stored preferences first.
      .replace(MODULE_SCRIPT, `${MODULE_SCRIPT}await window.__studioStorageReady;`)
      .replace(
        "</body>",
        // A classic script at the end of <body> runs before Trunk's deferred module script.
        `<script src="${STUDIO_RELAY_PATH}" data-app="${appId}"></script></body>`,
      )
  );
}

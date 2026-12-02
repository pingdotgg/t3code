import { canvasBounds, type CanvasFrame } from "@t3tools/shared/canvas";

export const MAX_LIVE_CANVAS_FRAMES = 8;
const TOUCH_TARGET_SIZE = 44;
const RENEW_BEFORE_EXPIRY_MS = 2 * 60_000;

const escapeHtml = (text: string) =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

function placeCards(frames: ReadonlyArray<CanvasFrame>, scale: number, x: number, y: number) {
  const cards = frames.map((frame) => ({
    frame,
    left: (frame.x - x) * scale,
    top: (frame.y - y) * scale,
    width: Math.max(TOUCH_TARGET_SIZE, frame.width * scale),
  }));

  for (const card of [...cards].sort((a, b) => a.frame.x - b.frame.x)) {
    for (const other of cards) {
      if (other.frame.x + other.frame.width <= card.frame.x) {
        card.left = Math.max(card.left, other.left + other.width);
      }
    }
  }

  for (const card of [...cards].sort((a, b) => a.frame.y - b.frame.y)) {
    for (const other of cards) {
      if (
        other.frame.y + other.frame.height <= card.frame.y &&
        other.left < card.left + card.width &&
        card.left < other.left + other.width
      ) {
        card.top = Math.max(
          card.top,
          other.top + TOUCH_TARGET_SIZE + (card.frame.y - other.frame.y) * scale,
        );
      }
    }
  }
  return cards;
}

export function canvasBoardDocument(input: {
  readonly frames: ReadonlyArray<CanvasFrame>;
  readonly viewportWidth: number;
  readonly secret: string;
  readonly scheme: "light" | "dark";
  readonly addToChatLabel: string;
  readonly previewFailedLabel: string;
}) {
  const { frames, viewportWidth, secret, scheme, addToChatLabel, previewFailedLabel } = input;
  const bounds = canvasBounds(frames);
  if (bounds === null) return "";
  const scale = Math.min(1, Math.max(0, viewportWidth - 32) / frames[0]!.width);
  const layout = placeCards(frames, scale, bounds.x, bounds.y);
  const width = Math.max(...layout.map((card) => card.left + card.width));
  const height = Math.max(
    ...layout.map((card) => card.top + TOUCH_TARGET_SIZE + card.frame.height * scale),
  );
  const cards = layout.map(({ frame, left, top, width }, index) => {
    const name = escapeHtml(frame.name);
    return `
      <section style="left:${16 + left}px;top:${16 + top}px;width:${width}px;--w:${frame.width}px;--h:${frame.height}px">
        <header>
          <button type="button" data-open="${index}" title="${name}">
            <span>${name}</span>${width >= 180 ? `<small>${frame.width} × ${frame.height}</small>` : ""}${width >= 120 ? '<span aria-hidden="true">↗</span>' : ""}
          </button>
          ${width >= 132 ? `<button type="button" data-add="${index}" aria-label="${escapeHtml(addToChatLabel)}" title="${escapeHtml(addToChatLabel)}" hidden>⊕</button>` : ""}
        </header>
        <div class="preview" data-title="${name}">
          <span hidden>${escapeHtml(previewFailedLabel)}</span>
        </div>
      </section>`;
  });
  // oxlint-disable-next-line t3code/no-untranslated-copy -- the board receives translated labels from React
  return `<!doctype html>
<html>
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, minimum-scale=0.25, maximum-scale=4, shrink-to-fit=no">
<meta name="referrer" content="no-referrer">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${secret}'; frame-src http: https:; base-uri 'none'">
<style>
  :root { color-scheme: ${scheme}; font: 14px -apple-system, system-ui, sans-serif; -webkit-text-size-adjust: 100%; }
  body { margin: 0; background: Canvas; color: CanvasText; }
  main { position: relative; --scale: ${scale}; min-width: 100vw; min-height: 100vh;
    width: ${width + 240}px; height: ${height + 32}px; }
  section { position: absolute; }
  header { display: flex; height: ${TOUCH_TARGET_SIZE}px; align-items: stretch; }
  button { border: 0; color: inherit; background: Canvas; font: inherit; cursor: pointer; }
  button[data-open] { flex: 1; min-width: ${TOUCH_TARGET_SIZE}px; display: flex; align-items: center; gap: 8px; padding: 0 8px; }
  button[data-open] span:first-child { flex: 1; text-align: start; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
  button[data-add] { min-width: ${TOUCH_TARGET_SIZE}px; font-size: 20px; }
  small { opacity: 0.65; white-space: nowrap; }
  .preview { display: grid; place-items: center; overflow: hidden; position: relative; border-radius: 6px;
    background: color-mix(in srgb, CanvasText 5%, Canvas);
    box-shadow: 0 0 0 1px color-mix(in srgb, CanvasText 15%, transparent);
    width: calc(var(--w) * var(--scale)); height: calc(var(--h) * var(--scale)); }
  .preview span { padding: 8px; text-align: center; }
  iframe { position: absolute; inset: 0; border: 0; pointer-events: none;
    width: var(--w); height: var(--h); transform: scale(var(--scale)); transform-origin: 0 0; }
</style>
</head>
<body>
<main>${cards.join("")}</main>
<script nonce="${secret}">
(() => {
  const send = (kind, value) => window.ReactNativeWebView.postMessage(JSON.stringify({ secret: "${secret}", kind, value }));
  const board = document.querySelector("main");
  const previews = Array.from(document.querySelectorAll(".preview"));
  window.scrollTo(board.firstElementChild.offsetLeft - 16, board.firstElementChild.offsetTop - 16);
  board.addEventListener("click", (event) => {
    const button = event.target.closest("button");
    if (!event.isTrusted || !button) return;
    if (button.dataset.open !== undefined) send("open", Number(button.dataset.open));
    if (button.dataset.add !== undefined) send("add", Number(button.dataset.add));
  });
  const intersecting = new Set();
  const sources = new Map();
  const loaded = new Map();
  const renewing = new Map();
  let live = [];
  function clearPreview(index) {
    const current = loaded.get(index);
    if (current) {
      clearTimeout(current.timer);
      current.frame.remove();
      loaded.delete(index);
    }
    previews[index].firstElementChild.hidden = true;
  }
  const observer = new IntersectionObserver((entries) => {
    for (const entry of entries) {
      const index = previews.indexOf(entry.target);
      if (entry.isIntersecting) intersecting.add(index);
      else intersecting.delete(index);
    }
    const next = Array.from(intersecting).slice(0, ${MAX_LIVE_CANVAS_FRAMES});
    if (next.join() === live.join()) return;
    for (const index of live) {
      if (!next.includes(index)) clearPreview(index);
    }
    const entered = next.filter((index) => !live.includes(index));
    live = next;
    send("visible", live);
    for (const index of entered) {
      const source = sources.get(index);
      if (source) showPreview(index, source);
    }
  });
  previews.forEach((preview) => observer.observe(preview));
  function renew(index, url) {
    if (renewing.get(index) === url) return;
    renewing.set(index, url);
    send("renew", index);
  }
  function showPreview(index, source) {
    const now = Date.now();
    if (source.expiresAt <= now) {
      renew(index, source.url);
      return;
    }
    const current = loaded.get(index)?.source;
    if (current?.url === source.url ||
        (current?.revision === source.revision && current.expiresAt - now > ${RENEW_BEFORE_EXPIRY_MS})) return;
    clearPreview(index);
    const preview = previews[index];
    const frame = document.createElement("iframe");
    frame.setAttribute("sandbox", "allow-scripts allow-forms");
    frame.setAttribute("tabindex", "-1");
    frame.setAttribute("aria-hidden", "true");
    frame.title = preview.dataset.title;
    frame.src = source.url;
    preview.append(frame);
    const timer = setTimeout(() => {
      const next = sources.get(index);
      if (next && next.url !== source.url) showPreview(index, next);
      else renew(index, source.url);
    }, Math.max(0, source.expiresAt - now - ${RENEW_BEFORE_EXPIRY_MS}));
    loaded.set(index, { frame, source, timer });
  }
  window.setCanvasPreview = (index, source) => {
    if (!live.includes(index)) return;
    if (source) {
      sources.set(index, source);
      showPreview(index, source);
    } else {
      sources.delete(index);
      renewing.delete(index);
      clearPreview(index);
      previews[index].firstElementChild.hidden = false;
    }
  };
  window.setCanvasAddToChatEnabled = (enabled) => {
    for (const button of board.querySelectorAll("[data-add]")) button.hidden = !enabled;
  };
  send("ready", null);
})();
</script>
</body>
</html>`;
}

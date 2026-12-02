import { canvasBounds, type CanvasFrame } from "@t3tools/shared/canvas";

export const MAX_LIVE_CANVAS_FRAMES = 8;
const TOUCH_TARGET_SIZE = 44;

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
          ${width >= 2 * TOUCH_TARGET_SIZE ? `<button type="button" data-add="${index}" aria-label="${escapeHtml(addToChatLabel)}" title="${escapeHtml(addToChatLabel)}" hidden>⊕</button>` : ""}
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
  button[data-open] { box-sizing: border-box; flex: 1; min-width: ${TOUCH_TARGET_SIZE}px; display: flex; align-items: center; gap: 8px; padding: 0 8px; }
  button[data-open] span:first-child { flex: 1; text-align: start; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
  button[data-add] { flex: 0 0 ${TOUCH_TARGET_SIZE}px; padding: 0; font-size: 20px; }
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
  const grants = new Map();
  const loaded = new Map();
  let live = [];
  function clearPreview(index) {
    loaded.get(index)?.frame.remove();
    loaded.delete(index);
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
      if (!next.includes(index)) {
        clearTimeout(grants.get(index)?.timer);
        clearPreview(index);
      }
    }
    const entered = next.filter((index) => !live.includes(index));
    live = next;
    send("visible", live);
    for (const index of entered) {
      const grant = grants.get(index);
      if (grant) showPreview(index, grant);
    }
  });
  previews.forEach((preview) => observer.observe(preview));
  function renew(index, grant) {
    if (grant.renewRequested) return;
    grant.renewRequested = true;
    send("renew", index);
  }
  function showPreview(index, grant) {
    const remaining = grant.renewAt - Date.now();
    if (remaining <= 0) {
      renew(index, grant);
      return;
    }
    grant.timer = setTimeout(() => renew(index, grant), remaining);
    if (loaded.get(index)?.revision === grant.revision) return;
    clearPreview(index);
    const preview = previews[index];
    const frame = document.createElement("iframe");
    frame.setAttribute("sandbox", "allow-scripts allow-forms");
    frame.setAttribute("tabindex", "-1");
    frame.setAttribute("aria-hidden", "true");
    frame.title = preview.dataset.title;
    frame.src = grant.url;
    preview.append(frame);
    loaded.set(index, { frame, revision: grant.revision });
  }
  window.setCanvasPreview = (index, source) => {
    if (!live.includes(index)) return;
    const previous = grants.get(index);
    if (source && previous?.url === source.url && previous.revision === source.revision) return;
    clearTimeout(previous?.timer);
    if (source) {
      const grant = { ...source, renewAt: Date.now() + source.remainingMs, renewRequested: false };
      grants.set(index, grant);
      showPreview(index, grant);
    } else {
      grants.delete(index);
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

import { canvasBounds, type CanvasFrame } from "@t3tools/shared/canvas";

export const MAX_LIVE_CANVAS_FRAMES = 8;

const escapeHtml = (text: string) =>
  text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;");

export function canvasBoardDocument(input: {
  readonly frames: ReadonlyArray<CanvasFrame>;
  readonly secret: string;
  readonly scheme: "light" | "dark";
  readonly addToChatLabel: string | null;
  readonly previewFailedLabel: string;
}) {
  const { frames, secret, scheme, addToChatLabel, previewFailedLabel } = input;
  const bounds = canvasBounds(frames);
  if (bounds === null) return "";
  const cards = frames.map((frame, index) => {
    const name = escapeHtml(frame.name);
    return `
      <section style="--x:${frame.x - bounds.x}px;--y:${frame.y - bounds.y}px;--w:${frame.width}px;--h:${frame.height}px">
        <header>
          <button type="button" data-open="${index}" title="${name}">
            <span>${name}</span><small>${frame.width} × ${frame.height}</small><span aria-hidden="true">↗</span>
          </button>
          ${addToChatLabel === null ? "" : `<button type="button" data-add="${index}" aria-label="${escapeHtml(addToChatLabel)}" title="${escapeHtml(addToChatLabel)}">⊕</button>`}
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
  main { position: relative; --scale: 1; min-width: 100vw; min-height: 100vh;
    width: calc(${bounds.width}px * var(--scale) + 240px);
    height: calc(${bounds.height}px * var(--scale) + 76px); }
  section { position: absolute; width: calc(var(--w) * var(--scale));
    left: calc(16px + var(--x) * var(--scale)); top: calc(16px + var(--y) * var(--scale)); }
  header { display: flex; width: max(100%, 220px); height: 44px; align-items: stretch; }
  button { border: 0; color: inherit; background: Canvas; font: inherit; cursor: pointer; }
  button[data-open] { width: 100%; min-width: 0; display: flex; align-items: center; gap: 8px; padding: 0 8px; }
  button[data-open] span:first-child { flex: 1; text-align: start; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
  button[data-add] { min-width: 44px; font-size: 20px; }
  small { opacity: 0.65; white-space: nowrap; }
  .preview { display: grid; place-items: center; overflow: hidden; position: relative; border-radius: 6px;
    background: color-mix(in srgb, CanvasText 5%, Canvas);
    box-shadow: 0 0 0 1px color-mix(in srgb, CanvasText 15%, transparent);
    height: calc(var(--h) * var(--scale)); }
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
  const fit = () => {
    const scale = Math.max(0.05, Math.min(1, (window.innerWidth - 32) / ${frames[0]!.width}));
    board.style.setProperty("--scale", scale);
  };
  fit();
  window.scrollTo(board.firstElementChild.offsetLeft - 16, board.firstElementChild.offsetTop - 16);
  window.addEventListener("resize", fit);
  board.addEventListener("click", (event) => {
    const button = event.target.closest("button");
    if (!event.isTrusted || !button) return;
    if (button.dataset.open !== undefined) send("open", Number(button.dataset.open));
    if (button.dataset.add !== undefined) send("add", Number(button.dataset.add));
  });
  const intersecting = new Set();
  const sources = new Map();
  let live = [];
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
        previews[index].querySelector("iframe")?.remove();
        previews[index].firstElementChild.hidden = true;
      }
    }
    live = next;
    for (const index of live) {
      const source = sources.get(index);
      if (source) showPreview(index, ...source);
    }
    send("visible", live);
  });
  previews.forEach((preview) => observer.observe(preview));
  function showPreview(index, src, failed) {
    const preview = previews[index];
    preview.firstElementChild.hidden = !failed;
    const existing = preview.querySelector("iframe");
    if (!src) {
      existing?.remove();
      return;
    }
    if (existing?.getAttribute("src") === src) return;
    existing?.remove();
    const frame = document.createElement("iframe");
    frame.setAttribute("sandbox", "allow-scripts allow-forms");
    frame.setAttribute("tabindex", "-1");
    frame.setAttribute("aria-hidden", "true");
    frame.title = preview.dataset.title;
    frame.src = src;
    preview.append(frame);
  }
  window.setCanvasPreview = (index, src, failed) => {
    sources.set(index, [src, failed]);
    if (live.includes(index)) showPreview(index, src, failed);
  };
})();
</script>
</body>
</html>`;
}

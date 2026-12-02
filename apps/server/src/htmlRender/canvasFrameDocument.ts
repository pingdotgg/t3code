import {
  blankNonMarkup,
  HOST_CONTEXT_CHANGED_METHOD,
  HTML_RENDER_FRAME_BRIDGE_SCRIPT,
  KEY_DOWN_METHOD,
  OPEN_IMAGE_METHOD,
  OPEN_LINK_METHOD,
  SHORTCUTS_METHOD,
  SIZE_CHANGED_METHOD,
  THEME_FRAGMENT_KEY,
} from "@t3tools/shared/htmlRender";

function prepareSrcdoc(html: string) {
  const scan = blankNonMarkup(html);
  let doctypeEnd = 0;
  let htmlEnd = 0;
  let headEnd = 0;
  let hasBase = false;
  for (const tag of scan.matchAll(
    /<(!doctype|[a-z][^"'<>/\s]*)(?=[\s/>])(?:[^"'<>]|"[^"]*"|'[^']*')*>/gi,
  )) {
    const end = tag.index + tag[0].length;
    switch (tag[1]?.toLowerCase()) {
      case "!doctype":
        doctypeEnd ||= end;
        break;
      case "html":
        htmlEnd ||= end;
        break;
      case "head":
        headEnd ||= end;
        break;
      case "base":
        hasBase ||= /\shref\s*=/i.test(tag[0]);
        break;
    }
  }
  const at = Math.max(doctypeEnd, headEnd || htmlEnd);
  // Srcdoc inherits the wrapper URL, so a fragment link needs its own base to stay in the frame.
  const base = hasBase ? "" : '<base href="about:srcdoc">';
  return (
    html.slice(0, at) +
    base +
    `<script>${HTML_RENDER_FRAME_BRIDGE_SCRIPT}</script>` +
    html.slice(at)
  );
}

export function wrapCanvasFrame(
  html: string,
  { width, height }: { width: number; height: number },
) {
  const srcdoc = prepareSrcdoc(html).replaceAll("&", "&amp;").replaceAll('"', "&quot;");

  return `<!doctype html>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
  html, body { margin: 0; }
  html { color-scheme: light dark; }
  #viewport {
    position: relative;
    width: 100%;
    max-width: ${width}px;
    aspect-ratio: ${width} / ${height};
    overflow: clip;
  }
  /* A frame with no background shows through when its color scheme matches this page's, so back it with that scheme's page color. */
  iframe {
    background: Canvas;
    position: absolute;
    inset: 0 auto auto 0;
    width: ${width}px;
    height: ${height}px;
    border: 0;
    transform-origin: top left;
  }
</style>
<script>
  const hostContextChanged = ${JSON.stringify(HOST_CONTEXT_CHANGED_METHOD)};
  const openImage = ${JSON.stringify(OPEN_IMAGE_METHOD)};
  const openLink = ${JSON.stringify(OPEN_LINK_METHOD)};
  const getFrame = () => document.getElementById("frame");

  function applyTheme(appearance) {
    document.documentElement.style.colorScheme = appearance === "light" ? "light" : "dark";
  }

  try {
    const match = /[#&]${THEME_FRAGMENT_KEY}=([^&]*)/.exec(location.hash);
    if (match) applyTheme(JSON.parse(decodeURIComponent(match[1])).appearance);
  } catch {}

  window.addEventListener("message", (event) => {
    const frame = getFrame();
    if (!frame) return;
    const message = event.data;
    if (message?.jsonrpc !== "2.0") return;
    if (event.source === window.parent) {
      if (message.method === hostContextChanged) applyTheme(message.params?.theme);
      if (message.method === ${JSON.stringify(SHORTCUTS_METHOD)}) {
        frame.contentWindow.postMessage(message, "*");
      }
    } else if (event.source === frame.contentWindow) {
      if (window.parent !== window) {
        if ([openImage, openLink, ${JSON.stringify(KEY_DOWN_METHOD)}].includes(message.method)) {
          window.parent.postMessage(message, "*");
        }
      } else if (document.activeElement === frame && navigator.userActivation?.isActive !== false) {
        if (message.method === openImage) window.ReactNativeWebView?.postMessage(JSON.stringify(message));
        if (message.method === openLink && /^https?:\\/\\//i.test(message.params?.url)) {
          window.open(message.params.url, "_blank", "noopener");
        }
      }
    }
  });
</script>
<div id="viewport">
  <iframe id="frame" title="Canvas frame" sandbox="allow-scripts allow-forms allow-popups allow-downloads" srcdoc="${srcdoc}"></iframe>
</div>
<script>
  const viewport = document.getElementById("viewport");
  const frame = getFrame();
  let reportedHeight;
  function fit() {
    const bounds = viewport.getBoundingClientRect();
    frame.style.transform = "scale(" + bounds.width / ${width} + ")";
    const height = Math.ceil(bounds.height);
    if (window.parent !== window && height !== reportedHeight) {
      reportedHeight = height;
      window.parent.postMessage({
        jsonrpc: "2.0",
        method: ${JSON.stringify(SIZE_CHANGED_METHOD)},
        params: { height }
      }, "*");
    }
  }
  new ResizeObserver(fit).observe(viewport);
  fit();
</script>`;
}

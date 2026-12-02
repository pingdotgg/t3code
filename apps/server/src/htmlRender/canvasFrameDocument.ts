// A srcdoc frame inherits its parent's base URL, so without this a link to #section leaves the frame.
function withSrcdocBase(html: string) {
  if (/<base\b/i.test(html)) return html;
  const base = '<base href="about:srcdoc">';
  const head = /<head\b[^>]*>/i.exec(html) ?? /<!doctype[^>]*>/i.exec(html);
  if (!head) return base + html;
  const at = head.index + head[0].length;
  return html.slice(0, at) + base + html.slice(at);
}

export function wrapCanvasFrame(
  html: string,
  { width, height }: { width: number; height: number },
) {
  const srcdoc = withSrcdocBase(html)
    .replace(
      /(<style id="t3-theme">[^<]*<\/style>)/,
      "$1<style>html{all:revert}body{margin:revert}</style>",
    )
    .replaceAll("&", "&amp;")
    .replaceAll('"', "&quot;");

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
  iframe {
    position: absolute;
    inset: 0 auto auto 0;
    width: ${width}px;
    height: ${height}px;
    border: 0;
    transform-origin: top left;
  }
</style>
<script>
  const hostContextChanged = "ui/notifications/host-context-changed";
  const openImage = "t3/notifications/open-image";
  const openLink = "ui/open-link";
  const getFrame = () => document.getElementById("frame");
  let theme;

  function applyTheme(message) {
    theme = message;
    document.documentElement.style.colorScheme = message.params?.theme === "light" ? "light" : "dark";
  }

  try {
    const match = /[#&]t3-theme=([^&]*)/.exec(location.hash);
    if (match) {
      const initialTheme = JSON.parse(decodeURIComponent(match[1]));
      applyTheme({
        jsonrpc: "2.0",
        method: hostContextChanged,
        params: { theme: initialTheme.appearance, styles: { variables: initialTheme.variables } }
      });
    }
  } catch {}

  document.addEventListener("load", (event) => {
    if (theme && event.target === getFrame()) getFrame().contentWindow.postMessage(theme, "*");
  }, true);

  window.addEventListener("message", (event) => {
    const frame = getFrame();
    if (!frame) return;
    const message = event.data;
    if (message?.jsonrpc !== "2.0") return;
    if (event.source === window.parent) {
      if (message.method === hostContextChanged) applyTheme(message);
      if (message.method === hostContextChanged || message.method === "t3/notifications/shortcuts") {
        frame.contentWindow.postMessage(message, "*");
      }
    } else if (event.source === frame.contentWindow) {
      if (window.parent !== window) {
        if ([openImage, openLink, "t3/notifications/keydown"].includes(message.method)) {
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
        method: "ui/notifications/size-changed",
        params: { height }
      }, "*");
    }
  }
  new ResizeObserver(fit).observe(viewport);
  fit();
</script>`;
}

const policy = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "img-src data: blob:",
  "font-src data:",
  "worker-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
].join("; ");

export function pullRequestArtifactDocument(html: string, preview: boolean, height = "100dvh") {
  const escaped = html.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll('"', "&quot;");
  const content = preview
    ? `<iframe sandbox="allow-scripts" referrerpolicy="no-referrer" srcdoc="${escaped}" style="display:block;width:100%;height:${height};border:0"></iframe>`
    : `<pre style="margin:12px;font:13px/1.5 monospace">${escaped}</pre>`;
  return `<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${policy}"><meta name="viewport" content="width=device-width, initial-scale=1"><meta name="color-scheme" content="light dark"><body style="margin:0">${content}`;
}

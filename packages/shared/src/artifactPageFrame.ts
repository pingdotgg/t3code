/**
 * A page being edited is written into this empty frame instead of an `srcdoc`, which would take on
 * the desktop app's security policy and lose the page's web fonts and scripts.
 */
export const ARTIFACT_FRAME_PATH = "/api/artifacts/frame";

export const ARTIFACT_FRAME_READY = "t4-artifact-frame-ready";
export const ARTIFACT_FRAME_PAGE = "t4-artifact-frame-page";

/** The frame has no origin of its own, so the page in it cannot reach the app or this server. */
export const ARTIFACT_FRAME_HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "Content-Security-Policy": "sandbox allow-scripts allow-forms allow-popups",
  "Cache-Control": "no-store",
  "Referrer-Policy": "no-referrer",
  "X-Content-Type-Options": "nosniff",
};

export const ARTIFACT_FRAME_HTML = `<!doctype html><meta charset="utf-8"><title>Artifact</title><script>
addEventListener("message", function load(event) {
  if (event.source !== parent || !event.data || event.data.type !== ${JSON.stringify(ARTIFACT_FRAME_PAGE)}) return;
  removeEventListener("message", load);
  document.open();
  document.write(event.data.html);
  document.close();
});
parent.postMessage({ type: ${JSON.stringify(ARTIFACT_FRAME_READY)} }, "*");
</script>`;

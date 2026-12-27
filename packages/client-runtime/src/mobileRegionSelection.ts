// Adapted from Paolo Auletta (https://github.com/paolo-auletta/better-t3), MIT.
import { regionBox, type RegionSelection } from "./regionComment.ts";

// Nitro pan gestures expose translation but no start location. A transparent, local page
// keeps touch tracking on the display thread and sends just the two endpoints to either app.
export function mobileRegionOverlay(hint: string) {
  // oxlint-disable-next-line t3code/no-untranslated-copy -- The only displayed string is the translated hint.
  return `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1,user-scalable=no">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
    <style>
    html,body{margin:0;overflow:hidden;touch-action:none;user-select:none;-webkit-user-select:none;height:100%}
    aside{position:absolute;top:12px;left:50%;transform:translateX(-50%);padding:8px 14px;
      white-space:nowrap;border-radius:20px;background:#15171ded;color:white;font:14px system-ui}
    div{position:absolute;border-radius:6px;box-shadow:0 0 0 2px white,0 0 0 3px #171717,0 0 0 9999px #0004}
    </style>
    <aside>${hint.replaceAll("&", "&amp;").replaceAll("<", "&lt;")}</aside><div hidden></div>
    <script>
    const box = document.querySelector("div"), hint = document.querySelector("aside");
    let start;
    function reset() { start = null; box.hidden = true; hint.hidden = false; }
    document.onpointerdown = e => {
      if (!e.isPrimary) return;
      document.body.setPointerCapture(e.pointerId);
      start = e;
      hint.hidden = true;
      box.hidden = true;
    };
    document.onpointermove = e => {
      if (start?.pointerId !== e.pointerId) return;
      box.hidden = false;
      box.style.left = Math.min(start.clientX,e.clientX)+"px";
      box.style.top = Math.min(start.clientY,e.clientY)+"px";
      box.style.width = Math.abs(start.clientX-e.clientX)+"px";
      box.style.height = Math.abs(start.clientY-e.clientY)+"px";
    };
    document.onpointercancel = reset;
    document.onpointerup = e => {
      if (start?.pointerId !== e.pointerId) return;
      if (Math.abs(start.clientX-e.clientX)<5 || Math.abs(start.clientY-e.clientY)<5) return reset();
      document.onpointermove(e);
      window.ReactNativeWebView.postMessage(JSON.stringify([start.clientX,start.clientY,e.clientX,e.clientY,innerWidth,innerHeight]));
      start = null;
    };
    </script>`;
}

export function readMobileRegion(data: string): RegionSelection | null {
  let points: unknown;
  try {
    points = JSON.parse(data);
  } catch {
    return null;
  }
  if (!Array.isArray(points) || points.length !== 6 || !points.every(Number.isFinite)) return null;
  const [x, y, endX, endY, width, height] = points;
  const bounds = { width, height };
  const rect = regionBox({ x, y }, { x: endX, y: endY }, bounds);
  return rect.width >= 5 && rect.height >= 5 ? { rect, bounds, surface: "viewport" } : null;
}

export { CANVAS_MOTION_SCRIPT } from "./canvasMotion.ts";

// A fixed read in the controlled tab. No code or selectors come from the viewer.
// Frames are displayed offline, with only the selection bridge allowed to run.
export const CANVAS_SNAPSHOT_LIMIT = 3_000_000;

export const CANVAS_SNAPSHOT_SCRIPT = String.raw`(() => {
  if (!document.body || document.querySelector("iframe,object,embed") || !/^https?:$/.test(location.protocol) ||
      document.getElementsByTagName("*").length > 12000) return null;
  const doc = document.implementation.createHTMLDocument();
  const root = doc.importNode(document.documentElement, true);
  const originals = document.querySelectorAll("img,canvas,video");
  // A table can reuse the same icons hundreds of times. Rasterize each loaded
  // image once, while still counting every copy against the serialized limit.
  const images = new Map();
  let scratchCanvas = null;
  let scratchContext = null;
  let pixels = 0;
  let encoded = 0;
  for (const [i, copy] of root.querySelectorAll("img,canvas,video").entries()) {
    const original = originals[i];
    const image = copy.localName === "img";
    const key = image && (original.currentSrc || (!original.srcset && original.src));
    let src = key && (key.startsWith("data:image/") ? key : images.get(key));
    if (!src) {
      const w = original.naturalWidth || original.videoWidth || original.width;
      const h = original.naturalHeight || original.videoHeight || original.height;
      if (!w || !h) continue;
      const scale = Math.min(1, 2048 / Math.max(w,h));
      pixels += w * h * scale * scale;
      if (pixels > 6000000) return null;
      try {
        const bw = Math.round(w * scale);
        const bh = Math.round(h * scale);
        if (!scratchCanvas) {
          scratchCanvas = doc.createElement("canvas");
          scratchContext = scratchCanvas.getContext("2d");
        }
        if (scratchCanvas.width !== bw || scratchCanvas.height !== bh) {
          scratchCanvas.width = bw;
          scratchCanvas.height = bh;
        } else {
          scratchContext.clearRect(0, 0, bw, bh);
        }
        scratchContext.drawImage(original, 0, 0, bw, bh);
        src = scratchCanvas.toDataURL("image/png");
        if (key && original.complete) images.set(key, src);
      } catch { return null; }
    }
    encoded += src.length;
    if (encoded > ${CANVAS_SNAPSHOT_LIMIT}) return null;
    if (image) copy.src = src;
    else {
      // A canvas sized to its container by page scripts must still follow that
      // container when those scripts are absent in the offline copy.
      const parent = original.offsetParent;
      const fillsParent = copy.localName === "canvas" && parent &&
        getComputedStyle(original).position === "absolute" &&
        original.offsetLeft === 0 && original.offsetTop === 0 &&
        original.offsetWidth === parent.clientWidth && original.offsetHeight === parent.clientHeight;
      if (fillsParent) {
        copy.style.width = copy.style.height = "100%";
      }
      const fit = fillsParent ? "center / cover" : "center / 100% 100%";
      copy.style.background = 'url("' + src + '") ' + fit + ' no-repeat';
    }
  }
  const styles = [...document.querySelectorAll('style,link[rel~="stylesheet"]')];
  for (const [i, copy] of root.querySelectorAll('style,link[rel~="stylesheet"]').entries()) {
    const sheet = styles[i].sheet;
    if (!sheet || sheet.disabled) { copy.remove(); continue; }
    try {
      const style = doc.createElement("style");
      style.media = styles[i].media;
      style.textContent = Array.from(sheet.cssRules, r => r.cssText).join("\n").replace(/<\/style/gi, "<\\/style");
      copy.replaceWith(style);
    } catch { return null; }
  }
  for (const el of root.querySelectorAll("script,link,base,meta,iframe,object,embed,source,template,noscript,input[type=hidden]")) el.remove();
  for (const el of [root,...root.querySelectorAll("*")]) {
    if (el.localName === "textarea" || (el.hasAttribute("contenteditable") && el.getAttribute("contenteditable").toLowerCase() !== "false")) el.textContent = "";
    for (const name of el.getAttributeNames()) {
      const keepImage = name === "src" && el.localName === "img" && el.getAttribute(name).startsWith("data:image/");
      const fragment = /^(xlink:)?href$/i.test(name) && el.getAttribute(name).startsWith("#");
      // Astro and Vue scope component CSS with empty marker attributes.
      if (/^data-(astro-cid-[a-z0-9]+|v-[a-f0-9]+)$/.test(name) && el.getAttribute(name) === "") continue;
      if (/^data-(state|theme|mode|size|variant|orientation|slot|side|align|disabled|active|selected)$/.test(name)) continue;
      if (!keepImage && !fragment && /^(on|data-|nonce$|integrity$|value$|checked$|selected$|src|action|formaction|ping$|autofocus|poster|href|xlink:href)/i.test(name)) el.removeAttribute(name);
    }
  }
  root.setAttribute("data-t3-scheme", matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
  root.setAttribute("data-t3-scroll-x", String(scrollX));
  root.setAttribute("data-t3-scroll-y", String(scrollY));
  const html = root.outerHTML;
  if (html.length > ${CANVAS_SNAPSHOT_LIMIT}) return null;
  const snapshot = JSON.stringify({html,width:innerWidth,height:innerHeight,url:location.href});
  return snapshot.length <= ${CANVAS_SNAPSHOT_LIMIT} ? snapshot : null;
})()`;

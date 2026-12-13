import { ASSISTANT_CITATION_MAX_TEXT_LENGTH } from "@t3tools/contracts";

export const FRAME_SELECTION = "t3-frame-selection";
export const FRAME_REVEAL = "t3-frame-reveal";

// Paint only eligible text at its laid-out coordinates. Cloning HTML or CSS could reload
// resources, replay scripts, or expose form state from the opaque document.
const viewportScript = String.raw`
  function snapshot(chunks, selection) {
    const root = document.scrollingElement || document.documentElement;
    const mark = selection.getBoundingClientRect();
    const x = mark.left + mark.width / 2, y = mark.top + mark.height / 2;
    // Crop around the quote rather than shrinking long documents to fit a pixel budget.
    const width = Math.min(root.scrollWidth, 1080), height = Math.min(root.scrollHeight, 2800);
    const left = Math.max(0, Math.min(scrollX + x - width / 2, root.scrollWidth - width)) - scrollX;
    const top = Math.max(0, Math.min(scrollY + y - height / 2, root.scrollHeight - height)) - scrollY;
    const scale = Math.min(1.5, 4096 / height, Math.sqrt(3100000 / (width * height)));
    const canvas = document.createElement("canvas");
    canvas.width = Math.floor(width * scale);
    canvas.height = Math.floor(height * scale);
    const ctx = canvas.getContext("2d");
    ctx.scale(scale, scale);
    ctx.translate(-left, -top);
    ctx.fillStyle = "white";
    ctx.fillRect(left, top, width, height);
    const painted = new Set();
    function background(el) {
      if (!el) return;
      background(el.parentElement);
      const style = getComputedStyle(el);
      if (el !== root && (style.overflowX !== "visible" || style.overflowY !== "visible")) {
        const r = el.getBoundingClientRect();
        ctx.beginPath();
        ctx.rect(r.left, r.top, r.width, r.height);
        ctx.clip();
      }
      if (painted.has(el)) return;
      painted.add(el);
      if (style.backgroundColor === "rgba(0, 0, 0, 0)") return;
      ctx.fillStyle = style.backgroundColor;
      if (el === document.documentElement || el === document.body) {
        ctx.fillRect(left, top, width, height);
      } else {
        for (const r of el.getClientRects()) ctx.fillRect(r.left, r.top, r.width, r.height);
      }
    }
    const range = document.createRange();
    const visible = r => r.bottom > top && r.top < top + height && r.right > left && r.left < left + width;
    // Hit testing misses offscreen and pointer-events:none overlays. Omit text under
    // any unrelated box, and skip effects whose masking we cannot reproduce.
    const boxes = [];
    const elements = document.querySelectorAll("body *");
    if (elements.length > 5000) return;
    for (const el of elements) {
      for (const r of el.getClientRects()) {
        if (visible(r) && r.width && r.height) boxes.push({ el, r });
      }
    }
    const safe = new Map();
    function canPaint(el) {
      if (!el) return true;
      if (safe.has(el)) return safe.get(el);
      const css = getComputedStyle(el);
      const ok = css.visibility === "visible" && css.opacity === "1" && css.clip === "auto" &&
        css.clipPath === "none" && css.filter === "none" && css.maskImage === "none" &&
        css.mixBlendMode === "normal" && css.backgroundImage === "none" &&
        (!css.webkitTextSecurity || css.webkitTextSecurity === "none") &&
        (!css.webkitTextFillColor || css.webkitTextFillColor === css.color) &&
        getComputedStyle(el, "::before").content === "none" &&
        getComputedStyle(el, "::after").content === "none" && canPaint(el.parentElement);
      safe.set(el, ok);
      return ok;
    }
    let budget = 32000;
    function draw(node, from, to) {
      range.setStart(node, from);
      range.setEnd(node, to);
      const rect = range.getBoundingClientRect();
      if (!visible(rect) || !rect.width) return;
      if (to - from > 1 && range.getClientRects().length > 1) {
        const mid = (from + to) >> 1;
        draw(node, from, mid);
        draw(node, mid, to);
        return;
      }
      ctx.fillText(node.substringData(from, to - from), rect.left, rect.top + rect.height / 2, rect.width);
    }
    ctx.textBaseline = "middle";
    let drawn = false;
    for (const {node} of chunks) {
      range.selectNodeContents(node);
      const bounds = range.getBoundingClientRect();
      if (!visible(bounds) || !node.data.trim()) continue;
      budget -= node.length;
      if (budget < 0) return;
      const el = node.parentElement;
      const selected = selection.intersectsNode(node);
      if (!canPaint(el)) {
        if (selected) return;
        continue;
      }
      const lines = Array.from(range.getClientRects()).filter(visible);
      if (boxes.some(({ el: box, r }) => r.top < bounds.bottom && r.bottom > bounds.top &&
          !box.contains(node) && lines.some(line => r.left < line.right && r.right > line.left &&
            r.top < line.bottom && r.bottom > line.top))) {
        if (selected) return;
        continue;
      }
      if (selected) drawn = true;
      const style = getComputedStyle(el);
      ctx.save();
      background(el);
      ctx.font = style.fontStyle + " " + style.fontWeight + " " + style.fontSize + " " + style.fontFamily;
      ctx.fillStyle = style.color;
      ctx.letterSpacing = style.letterSpacing;
      for (const m of node.data.matchAll(/\S+/gu)) draw(node, m.index, m.index + m[0].length);
      ctx.restore();
    }
    if (!drawn) return;
    ctx.beginPath();
    for (const r of selection.getClientRects()) {
      if (visible(r)) ctx.rect(r.left, r.top, r.width, r.height);
    }
    ctx.fillStyle = "rgba(255,190,30,.48)";
    ctx.fill();
    return { pixels: ctx.getImageData(0, 0, canvas.width, canvas.height), focusY: (y - top) / height };
  }
`;

// Runs inside an opaque document. Never include form values, script text or page markup in quotes.
export const FRAME_QUOTE_SCRIPT = `<script>(function(){
  if (parent === window) return;
  const limit = ${ASSISTANT_CITATION_MAX_TEXT_LENGTH};
  function concealed(el) {
    for (; el; el = el.parentElement) {
      const css = getComputedStyle(el);
      if (css.opacity === "0" || css.maskImage !== "none" || css.clipPath !== "none" ||
          css.clip !== "auto" || css.filter !== "none" || css.color === "rgba(0, 0, 0, 0)" ||
          css.webkitTextFillColor === "rgba(0, 0, 0, 0)" ||
          (css.webkitTextSecurity && css.webkitTextSecurity !== "none")) return true;
    }
    return false;
  }
  function readPage(selection) {
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    let text = "", start, end, block;
    const chunks = [];
    for (let node; node = walker.nextNode();) {
      const el = node.parentElement;
      if (!node.length || el.isContentEditable || el.closest("script,style,noscript,textarea,select,[hidden],[aria-hidden=true]") ||
          !el.getClientRects().length || getComputedStyle(el).visibility !== "visible" || getComputedStyle(el).userSelect === "none") continue;
      const next = el.closest("p,div,li,td,th,h1,h2,h3,h4,h5,h6,section,article,pre,blockquote");
      if (text && next !== block) text += "\\n";
      block = next;
      if (selection && selection.intersectsNode(node)) {
        const from = node === selection.startContainer ? selection.startOffset : 0;
        const to = node === selection.endContainer ? selection.endOffset : node.length;
        if (from < to) {
          if (node.data.trim() && concealed(el)) return {};
          if (start === undefined) start = text.length + from;
          end = text.length + to;
        }
      }
      chunks.push({ node, offset: text.length });
      text += node.data;
    }
    return { text, chunks, start, end };
  }
  ${viewportScript}
  function capture() {
    const selection = getSelection();
    if (!selection || selection.isCollapsed || selection.rangeCount !== 1 ||
        document.activeElement?.matches("input,textarea,select") || document.activeElement?.isContentEditable) return null;
    const range = selection.getRangeAt(0);
    const {text, start, end, chunks} = readPage(range);
    if (start === undefined || end - start > limit) return null;
    const {left, top, width, height} = range.getBoundingClientRect();
    const value = { text: text.slice(start, end), start, left, top, width, height };
    try { Object.assign(value, snapshot(chunks, range)); } catch { /* Canvas access may be disabled. */ }
    return value;
  }
  let active = false;
  function report(value) {
    if (value || active) parent.postMessage({t3: "${FRAME_SELECTION}", value}, "*", value?.pixels ? [value.pixels.data.buffer] : []);
    active = !!value;
  }
  addEventListener("pointerdown", e => { if (e.isTrusted) report(null); }, true);
  addEventListener("pointerup", e => { if (e.isTrusted && e.button === 0) report(capture()); }, true);
  addEventListener("keyup", e => {
    if (!e.isTrusted) return;
    if (e.key === "Escape") report(null);
    else if (e.shiftKey || e.key === "Shift" || ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "a")) report(capture());
  }, true);
  document.addEventListener("selectionchange", () => { if (active && getSelection()?.isCollapsed) report(null); });
  addEventListener("scroll", () => report(null), true);
  addEventListener("message", async e => {
    const port = e.ports[0];
    if (e.source !== parent || e.data?.t3 !== "${FRAME_REVEAL}" || !port || !document.body) return;
    const {start, end, digest} = e.data;
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end <= start || end - start > limit) return;
    const {text, chunks} = readPage();
    const first = chunks.find(c => c.offset <= start && start < c.offset + c.node.length);
    const last = chunks.find(c => c.offset < end && end <= c.offset + c.node.length);
    if (!first || !last || !crypto.subtle) { port.postMessage(null); return; }
    const bytes = new TextEncoder().encode(text.slice(start, end));
    const actual = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
    if (actual.join() !== digest) { port.postMessage(null); return; }
    const range = document.createRange();
    range.setStart(first.node, start - first.offset);
    range.setEnd(last.node, end - last.offset);
    if (!range.collapsed) {
      first.node.parentElement.scrollIntoView({block:"center",inline:"nearest",behavior:"instant"});
      if (window.CSS?.highlights) {
        const style = document.createElement("style");
        style.textContent = "::highlight(t3-quote){background:rgba(255,190,30,.55)}";
        document.head.append(style);
        const mark = new Highlight(range);
        CSS.highlights.set("t3-quote", mark);
        setTimeout(() => {
          if (CSS.highlights.get("t3-quote") === mark) CSS.highlights.delete("t3-quote");
          style.remove();
        }, 3000);
      } else {
        const selection = getSelection();
        selection.removeAllRanges();
        selection.addRange(range);
      }
      const rect = range.getBoundingClientRect();
      port.postMessage(rect.height > 0 ? rect.top : null);
    }
    port.close();
  });
})();</script>`;

import { ASSISTANT_CITATION_MAX_TEXT_LENGTH } from "@t3tools/contracts";

export const FRAME_SELECTION = "t3-frame-selection";
export const FRAME_REVEAL = "t3-frame-reveal";

// Runs inside an opaque document. Never include form values, script text or page markup in quotes.
export const FRAME_QUOTE_SCRIPT = `<script>(function(){
  if (parent === window) return;
  const limit = ${ASSISTANT_CITATION_MAX_TEXT_LENGTH};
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
          if (start === undefined) start = text.length + from;
          end = text.length + to;
        }
      }
      chunks.push({ node, offset: text.length });
      text += node.data;
    }
    return { text, chunks, start, end };
  }
  function capture() {
    const selection = getSelection();
    if (!selection || selection.isCollapsed || selection.rangeCount !== 1 ||
        document.activeElement?.matches("input,textarea,select") || document.activeElement?.isContentEditable) return null;
    const range = selection.getRangeAt(0);
    const {text, start, end} = readPage(range);
    if (start === undefined || end - start > limit) return null;
    const {left, top, width, height} = range.getBoundingClientRect();
    return { text: text.slice(start, end), start, left, top, width, height };
  }
  let active = false;
  function report(value) {
    if (value || active) parent.postMessage({t3: "${FRAME_SELECTION}", value}, "*");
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

import { HTML_RENDER_FIND_PARAM } from "./protocol.ts";

window.addEventListener("message", (event) => {
  if (event.source !== window.parent || event.data !== HTML_RENDER_FIND_PARAM || !event.ports[0])
    return;
  const port = event.ports[0];
  const style = document.createElement("style");
  style.textContent =
    "::highlight(t3-find){background:#ffe196;color:#281900}::highlight(t3-active){background:#ffad25;color:#281900}";
  document.head.append(style);
  const clear = () => {
    CSS.highlights?.delete("t3-find");
    CSS.highlights?.delete("t3-active");
  };
  let runs,
    timer,
    revealed,
    revision = 0;
  function read() {
    runs = [];
    let run,
      remaining = 65536;
    const walker = document.createTreeWalker(
      document.body,
      NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT,
    );
    const range = document.createRange();
    for (let node; remaining && (node = walker.nextNode());) {
      if (node.nodeType === Node.ELEMENT_NODE) {
        if (node.localName === "br" && run && node.getClientRects().length) {
          run.text += " ";
          remaining--;
        }
        continue;
      }
      const el = node.parentElement;
      if (
        el.closest(
          "script,style,noscript,template,textarea,select,canvas,svg title,svg desc,defs,[hidden]",
        )
      )
        continue;
      range.selectNodeContents(node);
      const box = range.getBoundingClientRect();
      if (!box.width || !box.height || getComputedStyle(el).visibility !== "visible") continue;
      let block;
      for (let p = el; p; p = p.parentElement) {
        const css = getComputedStyle(p);
        if (css.opacity === "0" || css.contentVisibility === "hidden") {
          block = null;
          break;
        }
        if (!block && (p.localName === "text" || !/^(inline|contents)$/.test(css.display)))
          block = p;
      }
      if (!block) continue;
      if (run?.block !== block) {
        if (runs.length >= 4096) break;
        run = { block, text: "", nodes: [] };
        runs.push(run);
      }
      const text = node.data.slice(0, remaining);
      run.nodes.push({ node, start: run.text.length });
      run.text += text;
      remaining -= text.length;
    }
    port.postMessage({ revision: ++revision, segments: runs.map((run) => run.text) });
  }
  const schedule = () => {
    timer ??= setTimeout(() => {
      timer = undefined;
      read();
    }, 200);
  };
  const observer = new MutationObserver(schedule);
  observer.observe(document.body, {
    subtree: true,
    childList: true,
    characterData: true,
    attributes: true,
    attributeFilter: ["hidden", "class", "style", "open"],
  });
  window.addEventListener("resize", schedule);
  port.onmessage = ({ data }) => {
    if (!data) {
      clear();
      style.remove();
      clearTimeout(timer);
      observer.disconnect();
      window.removeEventListener("resize", schedule);
      port.close();
      return;
    }
    if (data.revision !== revision) return;
    clear();
    const inactive = window.Highlight && new Highlight();
    let active;
    for (const [index, [i, start, length]] of data.matches.entries()) {
      const nodes = runs[i].nodes;
      const a = nodes.findLast((n) => n.start <= start);
      const b = nodes.findLast((n) => n.start < start + length);
      const range = document.createRange();
      if (a.node.length < start - a.start || b.node.length < start + length - b.start) continue;
      range.setStart(a.node, start - a.start);
      range.setEnd(b.node, start + length - b.start);
      if (index === data.active) active = range;
      else inactive?.add(range);
    }
    if (inactive) CSS.highlights.set("t3-find", inactive);
    if (!active) return;
    if (inactive) CSS.highlights.set("t3-active", new Highlight(active));
    if (revealed !== data.selection) {
      revealed = data.selection;
      for (let p = active.startContainer.parentElement; p; p = p.parentElement) {
        if (p.scrollHeight <= p.clientHeight && p.scrollWidth <= p.clientWidth) continue;
        const box = active.getBoundingClientRect();
        const bounds =
          p === document.scrollingElement ? { top: 0, left: 0 } : p.getBoundingClientRect();
        const dy = box.top - bounds.top,
          dx = box.left - bounds.left;
        if (dy < 0 || dy + box.height > p.clientHeight) p.scrollTop += dy - p.clientHeight / 2;
        if (dx < 0 || dx + box.width > p.clientWidth) p.scrollLeft += dx - p.clientWidth / 2;
      }
    }
    const { top, height } = active.getBoundingClientRect();
    port.postMessage({ selection: data.selection, top, height });
  };
  read();
});

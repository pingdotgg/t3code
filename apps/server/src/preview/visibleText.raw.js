// oxlint-disable-next-line no-unused-vars -- Chromium runs this in an isolated world.
function visibleText(maxNodes, roles) {
  const width = innerWidth;
  const height = innerHeight;
  const items = [];
  const elements = [];
  let remaining = 32_000;
  let visited = 0;
  const semantic = "a[href],button,input,textarea,select,summary,img,h1,h2,h3,h4,h5,h6";
  const visible = (r, clip) =>
    r.width > 0 &&
    r.height > 0 &&
    r.left < clip.right &&
    r.top < clip.bottom &&
    r.right > clip.left &&
    r.bottom > clip.top;

  // Geometry is local to each document until we emit the viewport coordinates.
  function exposed(element, rect, clip) {
    const left = Math.max(clip.left, rect.left);
    const top = Math.max(clip.top, rect.top);
    const right = Math.min(clip.right, rect.right);
    const bottom = Math.min(clip.bottom, rect.bottom);
    if (left >= right || top >= bottom) return null;
    const root = element.getRootNode();
    const hit = root.elementFromPoint((left + right) / 2, (top + bottom) / 2);
    if (
      !hit ||
      (!element.contains(hit) &&
        !(hit.contains(element) && getComputedStyle(element).pointerEvents === "none"))
    )
      return null;
    return [left + clip.x, top + clip.y, right - left, bottom - top];
  }

  function add(element, box, clip) {
    const item = { box, lines: [], floating: clip.floating };
    items.push(item);
    elements.push(element);
    return item;
  }

  function readText(node, owner, clip) {
    const element = node.parentElement ?? node.getRootNode().host;
    if (!element || !node.data.trim()) return;
    const range = node.ownerDocument.createRange();
    range.selectNodeContents(node);
    if (!visible(range.getBoundingClientRect(), clip)) return;
    const rects = range.getClientRects();
    // A soft wrap has no newline in the DOM. Find each layout fragment's
    // endpoint once, including when the start of a long paragraph is offscreen.
    let previous = 0;
    let next = 0;
    function offset(count) {
      if (count === previous) return next;
      if (count === rects.length) return node.length;
      let low = next;
      let high = node.length;
      while (low < high) {
        const mid = Math.ceil((low + high) / 2);
        range.setEnd(node, mid);
        if (range.getClientRects().length > count) high = mid - 1;
        else low = mid;
      }
      previous = count;
      next = low;
      return low;
    }
    for (let index = 0; index < rects.length && remaining > 0; index++) {
      const rect = rects[index];
      const box = exposed(element, rect, clip);
      if (!box) continue;
      const text = node.data
        .slice(offset(index), offset(index + 1))
        .replace(/[\t\n\r ]+/g, " ")
        .slice(0, Math.min(2048, remaining));
      if (!text.trim()) continue;
      // Syntax-highlighted text can have a separate span for every token.
      // Batch consecutive text fragments without swallowing a link or control.
      const last = items.at(-1);
      if (!owner && last?.plain && last.floating === clip.floating && last.lines.length < 100)
        owner = last;
      if (!owner) {
        owner = add(node, null, clip);
        owner.plain = true;
      }
      if (owner.lines.length >= 100) return;
      owner.lines.push([...box, text]);
      remaining -= text.length;
    }
  }

  function visit(node, owner, clip, depth) {
    if (depth > 100 || ++visited > 40_000 || remaining <= 0) return;
    if (node.nodeType === Node.TEXT_NODE) return readText(node, owner, clip);
    if (node.nodeType !== Node.ELEMENT_NODE) return;
    if (node.matches("script,style,noscript,template,head,[aria-hidden=true],[inert]")) return;
    const style = getComputedStyle(node);
    if (
      node.matches("input[type=password]") ||
      (style.webkitTextSecurity && style.webkitTextSecurity !== "none")
    ) {
      // A control can inherit its accessible name or value from a masked descendant.
      if (owner) owner.masked = true;
      return;
    }
    if (
      style.display === "none" ||
      style.visibility !== "visible" ||
      style.contentVisibility === "hidden"
    )
      return;
    // Some sites place transparent, accessible checkboxes over visible menu icons.
    if (
      style.opacity === "0" &&
      !node.matches("input:is([type=checkbox],[type=radio])[aria-label]")
    )
      return;

    // Retain reading order while keeping floating controls above later text at hit-test time.
    if (
      !clip.floating &&
      (style.position === "sticky" || style.position === "fixed" || Number(style.zIndex) > 0)
    )
      clip = { ...clip, floating: true };

    if (node.localName === "iframe") {
      const child = node.contentDocument?.documentElement;
      if (!child) return; // Stay within the origin boundary.
      const rect = node.getBoundingClientRect();
      if (!exposed(node, rect, clip)) return;
      const x = rect.left + node.clientLeft;
      const y = rect.top + node.clientTop;
      visit(
        child,
        null,
        {
          x: clip.x + x,
          y: clip.y + y,
          floating: clip.floating,
          left: Math.max(0, clip.left - x),
          top: Math.max(0, clip.top - y),
          right: Math.min(node.clientWidth, clip.right - x),
          bottom: Math.min(node.clientHeight, clip.bottom - y),
        },
        depth + 1,
      );
      return;
    }

    if (
      node.matches(semantic) ||
      roles.includes(node.getAttribute("role")) ||
      (node.isContentEditable && !node.parentElement?.isContentEditable)
    ) {
      const rect = node.getBoundingClientRect();
      if (visible(rect, clip)) {
        const box = exposed(node, rect, clip);
        // A linked image already names the link. A linked heading needs only
        // one copy of the link text, not a second label across the entire row.
        if (owner && node.localName === "img") return;
        if (owner) owner.nested = true;
        if (items.length >= maxNodes) return;
        owner = add(node, box, clip);
      }
      // A textarea's DOM children hold the default value, not the user's current text.
      if (node.matches("input,select,textarea,img")) return;
    }
    if (
      node !== node.ownerDocument.documentElement &&
      style.display !== "contents" &&
      (style.overflowX !== "visible" || style.overflowY !== "visible")
    ) {
      const rect = node.getBoundingClientRect();
      clip = { ...clip };
      if (style.overflowX !== "visible") {
        clip.left = Math.max(clip.left, rect.left);
        clip.right = Math.min(clip.right, rect.right);
      }
      if (style.overflowY !== "visible") {
        clip.top = Math.max(clip.top, rect.top);
        clip.bottom = Math.min(clip.bottom, rect.bottom);
      }
      if (clip.left >= clip.right || clip.top >= clip.bottom) return;
    }
    const assigned = node.localName === "slot" ? node.assignedNodes({ flatten: true }) : null;
    const children = assigned?.length ? assigned : (node.shadowRoot ?? node).childNodes;
    for (const child of children) {
      // Finish the last control's text and masking checks even when no more nodes fit.
      if (visited >= 40_000 || (!owner && items.length >= maxNodes) || remaining <= 0) break;
      visit(child, owner, clip, depth + 1);
    }
  }
  if (document.documentElement) {
    visit(
      document.documentElement,
      null,
      { x: 0, y: 0, left: 0, top: 0, right: width, bottom: height },
      0,
    );
  }
  elements.layout = { width, height, items };
  return elements;
}

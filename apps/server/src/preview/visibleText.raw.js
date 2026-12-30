// oxlint-disable-next-line no-unused-vars -- Chromium runs this in an isolated world.
function visibleText(maxNodes, roles) {
  const width = innerWidth;
  const height = innerHeight;
  const items = [];
  const elements = [];
  let remaining = 32_000;
  let visited = 0;
  // The page cannot run while this reads it. Partial text beats a frozen page.
  const deadline = performance.now() + 1_000;
  const semantic = "a[href],button,input,textarea,select,summary,img,h1,h2,h3,h4,h5,h6";
  const visible = (r, clip) =>
    Math.max(r.left, clip.left) < Math.min(r.right, clip.right) &&
    Math.max(r.top, clip.top) < Math.min(r.bottom, clip.bottom);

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
    return [
      left * clip.scaleX + clip.x,
      top * clip.scaleY + clip.y,
      (right - left) * clip.scaleX,
      (bottom - top) * clip.scaleY,
    ];
  }

  function isMasked(style) {
    return (
      (style.webkitTextSecurity && style.webkitTextSecurity !== "none") ||
      /text-security/i.test(style.fontFamily)
    );
  }

  // A label elsewhere on the page can lend a control its masked text as a name, also through
  // something inside the control.
  const maskedLabels = new Map();
  const outer = new Map();
  function namedByMasked(element) {
    const root = element.getRootNode();
    const labels = [...(element.labels ?? [])];
    for (const named of [element, ...element.querySelectorAll("[aria-labelledby]")])
      for (const id of (named.getAttribute("aria-labelledby") ?? "").split(/\s+/))
        if (id) labels.push(root.getElementById(id));
    return labels.some((label) => {
      if (!label) return false;
      if (!maskedLabels.has(label))
        maskedLabels.set(
          label,
          [label, ...label.querySelectorAll("*")].some((el) => isMasked(getComputedStyle(el))),
        );
      return maskedLabels.get(label);
    });
  }

  function add(element, box, clip) {
    const item = { box, lines: [], floating: clip.floating };
    items.push(item);
    elements.push(element);
    return item;
  }

  // A sideways-scrolled line keeps its full text in the DOM. Cut it to the characters in view,
  // measuring from the edge where the line starts.
  function inView(node, start, end, rect, clip) {
    if (rect.left >= clip.left && rect.right <= clip.right) return [start, end];
    const style = getComputedStyle(node.parentElement ?? node.getRootNode().host);
    if (!style.writingMode.startsWith("horizontal")) return [start, end];
    const rtl = style.direction === "rtl";
    const range = node.ownerDocument.createRange();
    range.setStart(node, start);
    const reaching = (distance) => {
      let low = start + 1;
      let high = end;
      while (low < high) {
        const mid = (low + high) >> 1;
        range.setEnd(node, mid);
        if (range.getBoundingClientRect().width > distance) high = mid;
        else low = mid + 1;
      }
      return low;
    };
    return [
      reaching(rtl ? rect.right - clip.right : clip.left - rect.left) - 1,
      reaching(rtl ? rect.right - clip.left : clip.right - rect.left),
    ];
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
        .slice(...inView(node, offset(index), offset(index + 1), rect, clip))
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

  function mask(owner) {
    for (let item = owner; item; item = outer.get(item)) item.masked = true;
  }

  function visit(node, owner, clip, depth) {
    const text = node.nodeType === Node.TEXT_NODE;
    if (text ? !node.data.trim() : node.nodeType !== Node.ELEMENT_NODE) return;
    if (depth > 100 || ++visited > 40_000 || remaining <= 0 || performance.now() > deadline) {
      // What was not read could be masked.
      mask(owner);
      return;
    }
    if (text) return readText(node, owner, clip);
    // On a long page the parts out of view must not use up the budget before the view is reached.
    // They can still hold a fixed or absolute control, so only an element without children is
    // skipped. Inside a control everything is read, because its name may come from a masked child.
    let outside = false;
    if (!owner) {
      const rect = node.getBoundingClientRect();
      outside =
        rect.width > 0 &&
        rect.height > 0 &&
        !visible(rect, clip.view) &&
        node.scrollHeight <= node.clientHeight &&
        node.scrollWidth <= node.clientWidth;
      if (outside) visited -= 0.8;
      if (outside && !node.childElementCount && !node.shadowRoot) return;
    }
    if (node.matches("script,style,noscript,template,head,[aria-hidden=true],[inert]")) return;
    const style = getComputedStyle(node);
    if (node.matches("input[type=password]") || isMasked(style)) {
      // A control can inherit its accessible name or value from a masked descendant.
      mask(owner);
      return;
    }
    if (style.display === "none" || style.contentVisibility === "hidden") return;
    // A descendant can turn visibility back on, so only this element's own content is skipped.
    const hidden = style.visibility !== "visible";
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

    // Overflow clips a positioned element only from inside its containing block.
    if (style.position === "fixed") clip = { ...clip, ...clip.fixed };
    else if (style.position === "absolute") clip = { ...clip, ...clip.absolute };

    if (node.localName === "iframe") {
      if (hidden) return;
      const child = node.contentDocument?.documentElement;
      if (!child) return; // Stay within the origin boundary.
      const rect = node.getBoundingClientRect();
      if (!exposed(node, rect, clip)) return;
      // A CSS transform scales the frame's rect but not the coordinates inside it.
      const scaleX = rect.width / node.offsetWidth;
      const scaleY = rect.height / node.offsetHeight;
      const x = rect.left + node.clientLeft * scaleX;
      const y = rect.top + node.clientTop * scaleY;
      const bounds = {
        left: Math.max(0, (clip.left - x) / scaleX),
        top: Math.max(0, (clip.top - y) / scaleY),
        right: Math.min(node.clientWidth, (clip.right - x) / scaleX),
        bottom: Math.min(node.clientHeight, (clip.bottom - y) / scaleY),
      };
      visit(
        child,
        null,
        {
          x: clip.x + x * clip.scaleX,
          y: clip.y + y * clip.scaleY,
          scaleX: clip.scaleX * scaleX,
          scaleY: clip.scaleY * scaleY,
          floating: clip.floating,
          ...bounds,
          view: bounds,
          fixed: bounds,
          absolute: bounds,
        },
        depth + 1,
      );
      return;
    }

    if (
      !hidden &&
      // A heading inside a button is part of the button's label.
      !(owner?.button && node.matches("h1,h2,h3,h4,h5,h6,[role=heading]")) &&
      (node.matches(semantic) ||
        roles.includes(node.getAttribute("role")) ||
        (node.isContentEditable && !node.parentElement?.isContentEditable))
    ) {
      const rect = node.getBoundingClientRect();
      if (visible(rect, clip)) {
        const box = exposed(node, rect, clip);
        // A linked image already names the link. A linked heading needs only
        // one copy of the link text, not a second label across the entire row.
        if (owner && node.matches("img,[role=img]")) return;
        if (owner) owner.nested = true;
        if (items.length >= maxNodes) return;
        const parent = owner;
        owner = add(node, box, clip);
        if (parent) outer.set(owner, parent);
        owner.button = node.matches("button,[role=button]");
        const link = node.closest("a[href],[role=link]");
        owner.labelledLink = !!link?.matches("[aria-label],[aria-labelledby]");
        if (namedByMasked(node) || (link && namedByMasked(link))) owner.masked = true;
      }
      // A textarea's DOM children hold the default value, not the user's current text.
      if (node.matches("input,select,textarea,img")) return;
    }
    const root = node.ownerDocument.documentElement;
    if (
      node !== root &&
      // The viewport takes over the body's overflow unless the root sets its own.
      !(node === node.ownerDocument.body && getComputedStyle(root).overflowX === "visible") &&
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
    }
    const containsFixed =
      style.transform !== "none" ||
      style.translate !== "none" ||
      style.scale !== "none" ||
      style.rotate !== "none" ||
      style.perspective !== "none" ||
      style.filter !== "none" ||
      style.backdropFilter !== "none" ||
      /paint|layout|strict|content/.test(style.contain) ||
      /transform|translate|scale|rotate|perspective|filter/.test(style.willChange);
    if (containsFixed || style.position !== "static") {
      const { left, top, right, bottom } = clip;
      const bounds = { left, top, right, bottom };
      clip = { ...clip, absolute: bounds, ...(containsFixed && { fixed: bounds }) };
    }
    const assigned = node.localName === "slot" ? node.assignedNodes({ flatten: true }) : null;
    const children = assigned?.length ? assigned : (node.shadowRoot ?? node).childNodes;
    for (const child of children) {
      // Finish the last control's text and masking checks even when no more nodes fit.
      if (!owner && (visited >= 40_000 || items.length >= maxNodes || remaining <= 0)) break;
      if ((hidden || outside) && child.nodeType === Node.TEXT_NODE) continue;
      visit(child, owner, clip, depth + 1);
    }
  }
  if (document.documentElement) {
    const bounds = { left: 0, top: 0, right: width, bottom: height };
    visit(
      document.documentElement,
      null,
      {
        x: 0,
        y: 0,
        scaleX: 1,
        scaleY: 1,
        ...bounds,
        view: bounds,
        fixed: bounds,
        absolute: bounds,
      },
      0,
    );
  }
  elements.layout = { width, height, items };
  return elements;
}

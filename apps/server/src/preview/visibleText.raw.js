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
  // A nested scroller can move a control without changing a pixel, and only the page knows. The
  // listener is one function per world, so adding it again on the next read changes nothing.
  globalThis.t3PreviewMoved ??= () => globalThis.t3PreviewScrolled?.("");
  const watchScrolls = (root) =>
    root.addEventListener("scroll", globalThis.t3PreviewMoved, { capture: true, passive: true });
  watchScrolls(document);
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

  function isMasked(element, style) {
    return (
      element.matches("input[type=password]") ||
      (style.webkitTextSecurity && style.webkitTextSecurity !== "none") ||
      /text-security/i.test(style.fontFamily)
    );
  }

  // A label elsewhere on the page can lend a control its masked text as a name, also through
  // something inside the control or an open shadow root.
  const maskedLabels = new Map();
  const outer = new Map();
  function composedElements(root) {
    const found = new Set([root]);
    for (const el of found) {
      for (const child of el.children) found.add(child);
      for (const child of el.shadowRoot?.children ?? []) found.add(child);
      if (el.localName === "slot")
        for (const child of el.assignedElements({ flatten: true })) found.add(child);
    }
    found.delete(root);
    return found;
  }
  function namedByMasked(element) {
    const labels = [...(element.labels ?? [])];
    for (const named of [element, ...composedElements(element)]) {
      const ids = named.getAttribute("aria-labelledby");
      if (!ids) continue;
      const root = named.getRootNode();
      for (const id of ids.split(/\s+/)) if (id) labels.push(root.getElementById(id));
    }
    return labels.some((label) => {
      if (!label) return false;
      if (!maskedLabels.has(label))
        maskedLabels.set(
          label,
          [label, ...composedElements(label)].filter((el) => isMasked(el, getComputedStyle(el))),
        );
      return maskedLabels.get(label).some((el) => el !== element);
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
      const past = (offset) => {
        range.setEnd(node, offset);
        return range.getBoundingClientRect().width > distance;
      };
      let low = start + 1;
      let high = end;
      // The view is mostly near the start, and measuring half of a very long line is slow.
      for (let size = 256; low + size < high; size *= 2) {
        if (past(low + size)) high = low + size;
        else low += size + 1;
      }
      while (low < high) {
        const mid = (low + high) >> 1;
        if (past(mid)) high = mid;
        else low = mid + 1;
      }
      return low;
    };
    return [
      reaching(rtl ? rect.right - clip.right : clip.left - rect.left) - 1,
      reaching(rtl ? rect.right - clip.left : clip.right - rect.left),
    ];
  }

  // A plain-text file is one text node of any length. Find the part in view by position, because
  // measuring from the start of the node lays out every line above it.
  function linesInView(node, whole, style, clip) {
    const all = [0, node.length];
    if (
      node.length < 4000 ||
      whole.height < 2 * (clip.bottom - clip.top) ||
      clip.columns ||
      !style.writingMode.startsWith("horizontal")
    )
      return all;
    const range = node.ownerDocument.createRange();
    const first = (reached) => {
      let low = 0;
      let high = node.length;
      while (low < high) {
        const mid = (low + high) >> 1;
        let rect;
        // Collapsed white space has no box of its own.
        let end = mid;
        for (let size = 32; !rect?.height && end < node.length; size *= 2) {
          end = Math.min(node.length, mid + size);
          range.setStart(node, mid);
          range.setEnd(node, end);
          rect = range.getBoundingClientRect();
        }
        if (!rect.height || reached(rect)) high = mid;
        else low = mid + 1;
      }
      return low;
    };
    return [first((r) => r.bottom > clip.top), first((r) => r.top >= clip.bottom)];
  }

  function readText(node, owner, clip) {
    const element = node.parentElement ?? node.getRootNode().host;
    if (!element || !node.data.trim()) return;
    const range = node.ownerDocument.createRange();
    range.selectNodeContents(node);
    const whole = range.getBoundingClientRect();
    if (!visible(whole, clip)) return;
    const style = getComputedStyle(element);
    const [from, to] = linesInView(node, whole, style, clip);
    range.setStart(node, from);
    range.setEnd(node, to);
    const rects = range.getClientRects();
    // A soft wrap has no newline in the DOM. Find each layout fragment's end from its start.
    let next = from;
    function lineEnd() {
      const start = next;
      const count = (end) => {
        range.setStart(node, start);
        range.setEnd(node, end);
        return range.getClientRects().length;
      };
      let low = start;
      let high = to;
      // Preformatted text breaks at its newlines, and each has a box of its own. Otherwise, or
      // when the line wraps before that, grow from the start of the line.
      if (style.whiteSpaceCollapse === "preserve") {
        const newline = Math.max(start + 1, node.data.indexOf("\n", start));
        if (newline < to && count(newline + 1) === 2) return newline;
      }
      for (let size = 64; low + size < high; size *= 2) {
        if (count(low + size) <= 1) low += size;
        else high = low + size - 1;
      }
      while (low < high) {
        const mid = Math.ceil((low + high) / 2);
        if (count(mid) <= 1) low = mid;
        else high = mid - 1;
      }
      return low;
    }
    for (let index = 0; index < rects.length && remaining > 0; index++) {
      if (performance.now() > deadline) return;
      const rect = rects[index];
      const start = next;
      next = index === rects.length - 1 ? to : lineEnd();
      const box = exposed(element, rect, clip);
      if (!box) continue;
      const text = node.data
        .slice(...inView(node, start, next, rect, clip))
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
    const password = node.matches("input[type=password]");
    if ((password && owner) || (!password && isMasked(node, style))) {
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
      watchScrolls(node.contentDocument);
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
        if (password) owner.password = true;
        if (node.matches("input[type=number],input[type=range],[role=slider],[role=spinbutton]")) {
          const hasBound = (attr, aria) => {
            const raw = node.getAttribute(aria) ?? node.getAttribute(attr);
            return raw !== null && raw.trim() !== "" && Number.isFinite(Number(raw));
          };
          owner.hasMin = node.matches("input[type=range]") || hasBound("min", "aria-valuemin");
          owner.hasMax = node.matches("input[type=range]") || hasBound("max", "aria-valuemax");
        }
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
    if (style.columnCount !== "auto" || style.columnWidth !== "auto")
      clip = { ...clip, columns: true };
    if (node.shadowRoot) watchScrolls(node.shadowRoot);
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

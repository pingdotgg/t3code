// oxlint-disable-next-line no-unused-vars -- Chromium runs this in an isolated world.
function visibleText(maxNodes, roles) {
  const width = innerWidth;
  const height = innerHeight;
  const items = [];
  const elements = [];
  const roleSet = new Set(roles);
  const skipTags = new Set("script,style,noscript,template,head".split(","));
  const semanticTags = new Set(
    "button,input,textarea,select,summary,img,h1,h2,h3,h4,h5,h6".split(","),
  );
  const leafControlTags = new Set("input,select,textarea,img".split(","));
  const headingTags = new Set("h1,h2,h3,h4,h5,h6".split(","));
  const ariaAttrs =
    "aria-label,aria-labelledby,aria-expanded,aria-pressed,aria-checked,aria-selected,aria-disabled,aria-valuenow,aria-valuemin,aria-valuemax,disabled,checked,value".split(
      ",",
    );
  let remaining = 32_000;
  let visited = 0;
  // Keep each synchronous scan brief so the page stays responsive while reading.
  const deadline = performance.now() + 150;

  const state = (globalThis.__t3PreviewA11y ??= {
    nextPlainId: -1,
    plainIds: new WeakMap(),
    abort: null,
    watchedScrolls: new WeakSet(),
    watchedMutations: new WeakSet(),
    observer: null,
    lastScroll: 0,
    lastMutation: 0,
  });
  if (!state.abort || state.abort.signal.aborted) {
    state.abort = new AbortController();
    state.watchedScrolls = new WeakSet();
    state.watchedMutations = new WeakSet();
    state.observer = null;
  }
  const signal = state.abort.signal;
  globalThis.__t3PreviewA11yStop = () => {
    state.abort?.abort();
    state.observer?.disconnect();
    state.observer = null;
    state.watchedScrolls = new WeakSet();
    state.watchedMutations = new WeakSet();
  };

  const onScroll = ({ target }) => {
    if (target?.nodeType === Node.ELEMENT_NODE) {
      if (target.localName === "input" || target.localName === "textarea") return;
      if (target !== document.documentElement) {
        const r = target.getBoundingClientRect();
        if (
          r.width <= 0 ||
          r.height <= 0 ||
          r.right <= 0 ||
          r.bottom <= 0 ||
          r.left >= innerWidth ||
          r.top >= innerHeight
        )
          return;
      }
    }
    const now = performance.now();
    if (now - state.lastScroll < 80) return;
    state.lastScroll = now;
    globalThis.t3PreviewScrolled?.("");
  };
  const watchScrolls = (root) => {
    if (!root || state.watchedScrolls.has(root)) return;
    state.watchedScrolls.add(root);
    root.addEventListener("scroll", onScroll, { capture: true, passive: true, signal });
  };
  const watchMutations = (root) => {
    if (!root || state.watchedMutations.has(root)) return;
    state.watchedMutations.add(root);
    state.observer ??= new MutationObserver(() => {
      const now = performance.now();
      if (now - state.lastMutation < 100) return;
      state.lastMutation = now;
      globalThis.t3PreviewMutated?.("");
    });
    state.observer.observe(root, { subtree: true, attributes: true, attributeFilter: ariaAttrs });
  };
  watchScrolls(document);
  if (document.documentElement) watchMutations(document.documentElement);

  const visible = (r, clip) =>
    Math.max(r.left, clip.left) < Math.min(r.right, clip.right) &&
    Math.max(r.top, clip.top) < Math.min(r.bottom, clip.bottom);

  function belongsTo(hit, element, elementStyle) {
    if (!hit) return false;
    if (element.contains(hit)) return true;
    for (let cur = hit; cur;) {
      if (cur === element) return true;
      cur = cur.assignedSlot ?? cur.parentElement ?? cur.getRootNode?.().host ?? null;
    }
    if (element.labels?.length && [...element.labels].some((l) => l.contains(hit))) return true;
    if (
      hit.contains(element) &&
      (elementStyle ?? getComputedStyle(element)).pointerEvents === "none"
    )
      return true;
    // Transparent stretched-link overlay inside a card (e.g. Bootstrap .stretched-link).
    if (hit.closest?.("a[href]") && !hit.textContent.trim()) {
      const hs = getComputedStyle(hit);
      if (
        (hs.backgroundColor === "rgba(0, 0, 0, 0)" || hs.backgroundColor === "transparent") &&
        hs.backgroundImage === "none"
      )
        return true;
    }
    return false;
  }

  function pointVisibleInFrames(lx, ly, frames) {
    let x = lx;
    let y = ly;
    for (let i = frames.length - 1; i >= 0; i--) {
      const f = frames[i];
      x = x * f.scaleX + f.x;
      y = y * f.scaleY + f.y;
      if (!belongsTo(f.root.elementFromPoint(x, y), f.node)) return false;
    }
    return true;
  }

  // Geometry is local to each document until we emit the viewport coordinates.
  function exposed(element, rect, clip, elementStyle, narrow = false) {
    const left = Math.max(clip.left, rect.left);
    const top = Math.max(clip.top, rect.top);
    const right = Math.min(clip.right, rect.right);
    const bottom = Math.min(clip.bottom, rect.bottom);
    if (left >= right || top >= bottom) return null;
    const root = element.getRootNode();
    const midY = (top + bottom) / 2;
    const w = right - left;
    let hitX = (left + right) / 2;
    let edgeHit = false;
    let ok = belongsTo(root.elementFromPoint(hitX, midY), element, elementStyle);
    if (!ok && w > 12) {
      const inset = Math.min(8, w / 4);
      for (const candidate of [left + inset, right - inset]) {
        if (belongsTo(root.elementFromPoint(candidate, midY), element, elementStyle)) {
          ok = edgeHit = true;
          hitX = candidate;
          break;
        }
      }
    }
    if (!ok || (clip.frames.length && !pointVisibleInFrames(hitX, midY, clip.frames))) return null;
    const half = narrow && edgeHit ? Math.min(hitX - left, right - hitX) : w / 2;
    const boxLeft = narrow && edgeHit ? hitX - half : left;
    return [
      boxLeft * clip.scaleX + clip.x,
      top * clip.scaleY + clip.y,
      half * 2 * clip.scaleX,
      (bottom - top) * clip.scaleY,
    ];
  }

  function isMasked(element, style, checkPseudo = false) {
    if (
      (element.localName === "input" && element.type === "password") ||
      (style.webkitTextSecurity && style.webkitTextSecurity !== "none") ||
      /text-security/i.test(style.fontFamily)
    )
      return true;
    if (!checkPseudo) return false;
    for (const pseudo of ["::before", "::after"]) {
      const ps = getComputedStyle(element, pseudo);
      if (ps.content !== "none" && /text-security/i.test(ps.fontFamily)) return true;
    }
    return false;
  }

  const maskedControls = new WeakMap();
  const outer = new Map();
  const pushNode = (node, queue, seen) => {
    if (node?.nodeType === Node.ELEMENT_NODE && !seen.has(node)) {
      seen.add(node);
      queue.push(node);
    }
  };
  function expandComposed(el, queue, seen) {
    for (const c of el.children) pushNode(c, queue, seen);
    if (el.shadowRoot) for (const c of el.shadowRoot.children) pushNode(c, queue, seen);
    if (el.localName === "slot")
      for (const c of el.assignedElements({ flatten: true })) pushNode(c, queue, seen);
  }
  function collectLabelRefs(el, queue, seen) {
    for (const l of el.labels ?? []) pushNode(l, queue, seen);
    for (const l of el.ariaLabelledByElements ?? []) pushNode(l, queue, seen);
    const root = el.getRootNode();
    for (const attr of ["aria-labelledby", "aria-owns"]) {
      const ids = el.getAttribute(attr);
      if (ids)
        for (const id of ids.split(/\s+/)) if (id) pushNode(root.getElementById?.(id), queue, seen);
    }
  }
  function namedByMasked(element) {
    if (maskedControls.has(element)) return maskedControls.get(element);
    if (
      !element.childElementCount &&
      !element.shadowRoot &&
      !element.labels?.length &&
      !element.ariaLabelledByElements?.length &&
      !element.hasAttribute("aria-labelledby") &&
      !element.hasAttribute("aria-owns")
    ) {
      maskedControls.set(element, false);
      return false;
    }
    const ownSeen = new Set([element]);
    const ownQueue = [element];
    const labels = [];
    const labelSeen = new Set();
    for (let i = 0; i < ownQueue.length; i++) {
      if (ownQueue.length > 500 || performance.now() > deadline) {
        maskedControls.set(element, true);
        return true;
      }
      collectLabelRefs(ownQueue[i], labels, labelSeen);
      expandComposed(ownQueue[i], ownQueue, ownSeen);
    }
    for (let i = 0; i < labels.length; i++) {
      if (labels.length > 500 || performance.now() > deadline) {
        maskedControls.set(element, true);
        return true;
      }
      const el = labels[i];
      if (el !== element && isMasked(el, getComputedStyle(el), true)) {
        maskedControls.set(element, true);
        return true;
      }
      collectLabelRefs(el, labels, labelSeen);
      expandComposed(el, labels, labelSeen);
    }
    maskedControls.set(element, false);
    return false;
  }

  function addSemantic(element, box, clip) {
    const item = { box, lines: [], floating: clip.floating, handle: elements.length };
    items.push(item);
    elements.push(element);
    return item;
  }
  function addPlain(node, clip) {
    let id = state.plainIds.get(node);
    if (id === undefined) state.plainIds.set(node, (id = state.nextPlainId--));
    const item = { box: null, lines: [], floating: clip.floating, plain: true, id };
    items.push(item);
    return item;
  }

  function inView(node, start, end, rect, clip, style) {
    if (
      (rect.left >= clip.left && rect.right <= clip.right) ||
      !style.writingMode.startsWith("horizontal")
    )
      return [start, end];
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

  function linesInView(node, whole, style, clip) {
    if (
      node.length < 4000 ||
      whole.height < 2 * (clip.bottom - clip.top) ||
      clip.columns ||
      !style.writingMode.startsWith("horizontal")
    )
      return [0, node.length];
    const range = node.ownerDocument.createRange();
    const first = (reached) => {
      let low = 0;
      let high = node.length;
      while (low < high && performance.now() <= deadline) {
        const mid = (low + high) >> 1;
        let rect;
        for (let size = 32, end = mid; !rect?.height && end < node.length; size *= 2) {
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

  function readText(node, owner, clip, parentStyle) {
    const element = node.parentElement ?? node.getRootNode().host;
    if (!element || !node.data.trim()) return;
    const range = node.ownerDocument.createRange();
    range.selectNodeContents(node);
    const whole = range.getBoundingClientRect();
    if (!visible(whole, clip)) return;
    const style = parentStyle ?? getComputedStyle(element);
    const horizontal = style.writingMode.startsWith("horizontal");
    const [from, to] = linesInView(node, whole, style, clip);
    range.setStart(node, from);
    range.setEnd(node, to);
    const rects = range.getClientRects();
    let next = from;
    function lineEnd() {
      const start = next;
      const count = (end) => {
        range.setStart(node, start);
        range.setEnd(node, end);
        return range.getClientRects().length;
      };
      if (style.whiteSpaceCollapse === "preserve") {
        const nl = node.data.indexOf("\n", start);
        if (nl > start && nl < to && count(nl + 1) === 2) return nl;
      }
      let low = start;
      let high = to;
      for (let size = 64; low + size < high && performance.now() <= deadline; size *= 2) {
        if (count(low + size) <= 1) low += size;
        else high = low + size - 1;
      }
      while (low < high && performance.now() <= deadline) {
        const mid = Math.ceil((low + high) / 2);
        if (count(mid) <= 1) low = mid;
        else high = mid - 1;
      }
      return low;
    }
    for (let index = 0; index < rects.length && remaining > 0; index++) {
      if (performance.now() > deadline) return;
      const rect = rects[index];
      if (!clip.columns && horizontal && rect.top >= clip.bottom) break;
      const start = next;
      next = index === rects.length - 1 ? to : lineEnd();
      const box = exposed(element, rect, clip, style);
      if (!box) continue;
      const text = node.data
        .slice(...inView(node, start, next, rect, clip, style))
        .replace(/[\t\n\r ]+/g, " ")
        .slice(0, Math.min(2048, remaining));
      if (!text.trim()) continue;
      const last = items.at(-1);
      if (!owner && last?.plain && last.floating === clip.floating && last.lines.length < 100)
        owner = last;
      if (!owner) owner = addPlain(node, clip);
      const prev = owner.lines.at(-1);
      if (
        owner.plain &&
        prev &&
        horizontal &&
        Math.abs(box[1] - prev[1]) <= 3 &&
        Math.abs(box[3] - prev[3]) <= 4
      ) {
        const prevRight = prev[0] + prev[2];
        const gap = box[0] - prevRight;
        if (gap >= -2 && gap < Math.max(12, prev[3] * 1.2)) {
          const sep = gap > 2 && !/\s$/.test(prev[4]) && !/^\s/.test(text) ? " " : "";
          const joined = prev[4] + sep + text;
          if (joined.length <= 2048) {
            prev[2] = Math.max(prevRight, box[0] + box[2]) - prev[0];
            prev[4] = joined;
            remaining -= sep.length + text.length;
            continue;
          }
        }
      }
      if (owner.lines.length >= 100) return;
      owner.lines.push([...box, text]);
      remaining -= text.length;
    }
  }

  const mask = (owner) => {
    for (let item = owner; item; item = outer.get(item)) item.masked = true;
  };

  function visit(node, owner, clip, depth, parentStyle) {
    const text = node.nodeType === Node.TEXT_NODE;
    if (text ? !node.data.trim() : node.nodeType !== Node.ELEMENT_NODE) return;
    if (depth > 100 || ++visited > 40_000 || remaining <= 0 || performance.now() > deadline) {
      if (owner?.editable) owner.partial = true;
      else mask(owner);
      return;
    }
    if (text) return readText(node, owner, clip, parentStyle);
    const tag = node.localName;
    if (
      skipTags.has(tag) ||
      node.getAttribute("aria-hidden") === "true" ||
      node.hasAttribute("inert")
    )
      return;

    let rect = null;
    let outside = false;
    if (!owner || owner.editable) {
      rect = node.getBoundingClientRect();
      outside =
        rect.width > 0 &&
        rect.height > 0 &&
        !visible(rect, clip.view) &&
        node.scrollHeight <= node.clientHeight &&
        node.scrollWidth <= node.clientWidth;
      if (outside) visited -= 0.8;
      if (outside && !node.childElementCount && !node.shadowRoot) {
        if (owner?.editable) owner.partial = true;
        return;
      }
    }
    const style = getComputedStyle(node);
    const password = tag === "input" && node.type === "password";
    if (password && owner) {
      mask(owner);
      owner = null;
    } else if (!password && isMasked(node, style)) {
      mask(owner);
      return;
    }
    if (style.display === "none" || style.contentVisibility === "hidden") return;
    const hidden = style.visibility !== "visible";
    if (
      style.opacity === "0" &&
      !(
        tag === "input" &&
        (node.type === "checkbox" || node.type === "radio") &&
        node.hasAttribute("aria-label")
      )
    )
      return;

    if (
      !clip.floating &&
      (style.position === "sticky" || style.position === "fixed" || Number(style.zIndex) > 0)
    )
      clip = { ...clip, floating: true };
    if (style.position === "fixed") clip = { ...clip, ...clip.fixed };
    else if (style.position === "absolute") clip = { ...clip, ...clip.absolute };

    if (tag === "iframe") {
      if (hidden || !node.offsetWidth || !node.offsetHeight) return;
      const child = node.contentDocument?.documentElement;
      if (!child) return;
      watchScrolls(node.contentDocument);
      watchMutations(child);
      rect ??= node.getBoundingClientRect();
      if (!visible(rect, clip)) return;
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
          frames: [...clip.frames, { root: node.getRootNode(), node, x, y, scaleX, scaleY }],
          ...bounds,
          view: bounds,
          fixed: bounds,
          absolute: bounds,
        },
        depth + 1,
        null,
      );
      return;
    }

    const roleAttr = node.getAttribute("role");
    const isHeading = headingTags.has(tag) || roleAttr === "heading";
    const isLink = (tag === "a" && node.hasAttribute("href")) || roleAttr === "link";
    const isEditable = node.isContentEditable && !node.parentElement?.isContentEditable;
    const isSemantic =
      !hidden &&
      !outside &&
      !(owner?.button && isHeading) &&
      (semanticTags.has(tag) ||
        isLink ||
        (roleAttr !== null && roleSet.has(roleAttr)) ||
        isEditable);

    if (isSemantic) {
      rect ??= node.getBoundingClientRect();
      if (visible(rect, clip)) {
        const box = exposed(node, rect, clip, style, true);
        if (owner && (tag === "img" || roleAttr === "img")) return;
        if (owner) owner.nested = true;
        if (items.length >= maxNodes) {
          if (owner?.editable) owner.partial = true;
          else mask(owner);
          return;
        }
        const parent = owner;
        owner = addSemantic(node, box, clip);
        if (parent) outer.set(owner, parent);
        if (password) owner.password = true;
        if (isEditable) owner.editable = true;
        if (
          (tag === "input" && (node.type === "number" || node.type === "range")) ||
          roleAttr === "slider" ||
          roleAttr === "spinbutton"
        ) {
          const hasBound = (attr, aria) => {
            const raw = node.getAttribute(aria) ?? node.getAttribute(attr);
            return raw !== null && raw.trim() !== "" && Number.isFinite(Number(raw));
          };
          const isRange = tag === "input" && node.type === "range";
          owner.hasMin = isRange || hasBound("min", "aria-valuemin");
          owner.hasMax = isRange || hasBound("max", "aria-valuemax");
        }
        owner.button = tag === "button" || roleAttr === "button";
        const link = isLink ? node : node.closest("a[href],[role=link]");
        owner.labelledLink =
          !!link && (link.hasAttribute("aria-label") || link.hasAttribute("aria-labelledby"));
        if ((isHeading && link) || (isLink && node.closest("h1,h2,h3,h4,h5,h6,[role=heading]")))
          owner.needsAncestors = true;
        if (namedByMasked(node) || (link && link !== node && namedByMasked(link)))
          owner.masked = true;
      }
      if (leafControlTags.has(tag)) return;
    }

    const root = node.ownerDocument.documentElement;
    const clipsOverflow =
      node !== root &&
      !(node === node.ownerDocument.body && getComputedStyle(root).overflowX === "visible") &&
      style.display !== "contents" &&
      (style.overflowX !== "visible" || style.overflowY !== "visible");
    if (clipsOverflow) {
      rect ??= node.getBoundingClientRect();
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
    if (outside && clipsOverflow && containsFixed && !owner) return;
    if (containsFixed || style.position !== "static") {
      const bounds = { left: clip.left, top: clip.top, right: clip.right, bottom: clip.bottom };
      clip = { ...clip, absolute: bounds, ...(containsFixed && { fixed: bounds }) };
    }
    if (style.columnCount !== "auto" || style.columnWidth !== "auto")
      clip = { ...clip, columns: true };
    if (node.shadowRoot) {
      watchScrolls(node.shadowRoot);
      watchMutations(node.shadowRoot);
    }
    const assigned = tag === "slot" ? node.assignedNodes({ flatten: true }) : null;
    const children = assigned?.length ? assigned : (node.shadowRoot ?? node).childNodes;
    for (const child of children) {
      if (!owner && (visited >= 40_000 || items.length >= maxNodes || remaining <= 0)) break;
      if ((hidden || outside) && child.nodeType === Node.TEXT_NODE) continue;
      visit(child, owner, clip, depth + 1, style);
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
        frames: [],
        ...bounds,
        view: bounds,
        fixed: bounds,
        absolute: bounds,
      },
      0,
      null,
    );
  }
  elements.layout = { width, height, items };
  return elements;
}

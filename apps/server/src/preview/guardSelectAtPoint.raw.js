// oxlint-disable-next-line no-unused-vars -- Chrome evaluates this function in the page.
function guardSelectAtPoint(x, y, optionLimit) {
  const px = (s, k) =>
    (parseFloat(s[`border${k}Width`]) || 0) + (parseFloat(s[`padding${k}`]) || 0);
  const frameBox = (el, view) => {
    if (!view) return null;
    const s = view.getComputedStyle(el);
    if (s.visibility === "hidden" || s.visibility === "collapse") return null;
    for (let n = el; n; n = n.assignedSlot || n.parentElement || n.getRootNode().host) {
      const ns = n === el ? s : view.getComputedStyle(n);
      if (ns.rotate && ns.rotate !== "none" && ns.rotate !== "0deg") return null;
      if (ns.scale !== "none" && ns.scale?.split(/\s+/).some((v) => !(+v > 0))) return null;
      if (ns.transform && ns.transform !== "none") {
        const m = new view.DOMMatrix(ns.transform);
        if (!m.is2D || m.a <= 0 || m.d <= 0 || Math.abs(m.b) > 1e-6 || Math.abs(m.c) > 1e-6)
          return null;
      }
    }
    const r = el.getBoundingClientRect();
    const [sx, sy] = [r.width / el.offsetWidth, r.height / el.offsetHeight];
    if (!(sx > 0 && sy > 0 && Number.isFinite(sx) && Number.isFinite(sy))) return null;
    const [l, t, ri, b] = [
      r.left + px(s, "Left") * sx,
      r.top + px(s, "Top") * sy,
      r.right - px(s, "Right") * sx,
      r.bottom - px(s, "Bottom") * sy,
    ];
    return l < ri && t < b ? [l, t, ri, b, sx, sy] : null;
  };
  let [doc, fx, fy, element] = [document, x, y];
  try {
    while (true) {
      element = doc.elementFromPoint(fx, fy);
      while (element && element.shadowRoot) {
        const inner = element.shadowRoot.elementFromPoint(fx, fy);
        if (!inner || inner === element) break;
        element = inner;
      }
      if (!element || (element.tagName !== "IFRAME" && element.tagName !== "FRAME")) break;
      const [l, t, r, b, sx, sy] = frameBox(element, element.ownerDocument.defaultView) || [];
      if (!(fx >= l && fx < r && fy >= t && fy < b)) return null;
      // Cross-origin and opaque-origin sandboxed frames fail closed so the native picker works.
      doc = element.contentDocument;
      if (!doc || typeof doc.elementFromPoint !== "function") return null;
      [fx, fy] = [(fx - l) / sx, (fy - t) / sy];
    }
  } catch {
    return null;
  }
  if (element && element.tagName === "OPTION") element = element.closest("select");
  if (!element || element.tagName !== "SELECT") return null;
  const view = element.ownerDocument.defaultView;
  if (!view || element.multiple || element.size > 1 || element.matches(":disabled")) return null;
  // A customizable select draws its picker in the page, where the stream already shows it.
  if (
    view.getComputedStyle(element).appearance === "base-select" &&
    view.getComputedStyle(element, "::picker(select)").appearance === "base-select"
  )
    return null;
  if (element.options.length > optionLimit) return null;
  const preventDefault = view.Event.prototype.preventDefault;
  const state = { select: element, pressed: false, cancelled: false, frameBox };
  let settled = false;
  const settle = (event) => {
    if (settled || !event.composedPath().includes(element)) return;
    settled = true;
    state.pressed = !event.defaultPrevented;
    preventDefault.call(event);
    if (state.pressed) element.focus({ preventScroll: true });
  };
  // A page that stops the press keeps it from the bubbling guard, so stopping it settles it;
  // the page may still cancel it afterwards, which cancelled records.
  const watch = (event) => {
    event.preventDefault = function () {
      if (this.composedPath().includes(element)) state.cancelled = true;
      return preventDefault.call(this);
    };
    for (const name of ["stopPropagation", "stopImmediatePropagation"]) {
      const stop = event[name];
      event[name] = function () {
        settle(this);
        return stop.call(this);
      };
    }
  };
  view.addEventListener("mousedown", watch, true);
  view.addEventListener("mousedown", settle);
  state.stop = () => {
    view.removeEventListener("mousedown", watch, true);
    view.removeEventListener("mousedown", settle);
  };
  return state;
}

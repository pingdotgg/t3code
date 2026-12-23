// oxlint-disable-next-line no-unused-vars -- Chrome evaluates this function in the page.
function offerSelectMenu(labelLimit, optionLimit) {
  const select = this.select;
  // Page handlers ran in between: they may have added options or removed the select.
  if (!this.pressed || this.cancelled || !select.isConnected || !select.ownerDocument.defaultView)
    return null;
  if (select.multiple || select.size > 1 || select.matches(":disabled")) return null;
  if (select.options.length > optionLimit) return null;
  let { left, top, width, height } = select.getBoundingClientRect();
  if (width <= 0 || height <= 0) return null;
  const view = select.ownerDocument.defaultView;
  const { visibility } = view.getComputedStyle(select);
  if (visibility === "hidden" || visibility === "collapse") return null;
  try {
    for (let v = view; v !== window;) {
      const frame = v.frameElement;
      const pv = frame && frame.isConnected ? frame.ownerDocument.defaultView : null;
      const box = this.frameBox(frame, pv);
      if (!box) return null;
      const [l, t, , , sx, sy] = box;
      [left, top, width, height] = [l + left * sx, t + top * sy, width * sx, height * sy];
      v = pv;
    }
  } catch {
    return null;
  }
  const shown = (option) => {
    for (let node = option; node && node !== select; node = node.parentElement) {
      if (node.hidden || view.getComputedStyle(node).display === "none") return false;
    }
    return true;
  };
  this.offered = Array.from(select.options).filter(shown);
  if (this.offered.length === 0) return null;
  return {
    options: this.offered.map((option) => ({
      label: option.label.slice(0, labelLimit).replace(/[\uD800-\uDBFF]$/u, ""),
      disabled: option.matches(":disabled"),
    })),
    selectedIndex: this.offered.indexOf(select.options[select.selectedIndex]),
    x: left,
    y: top,
    width,
    height,
  };
}

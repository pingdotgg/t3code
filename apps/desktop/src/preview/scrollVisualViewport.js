// CDP can set the scale but not the offset. Scrolling a probe into view moves
// the visual viewport before the layout viewport.
(({ x, y }) => {
  const root = document.documentElement;
  const style = root.getAttribute("style");
  root.style.setProperty("scroll-padding", "0px", "important");
  const probe = document.createElement("div");
  // A 1px box rounds too much at fractional CSS zoom. Measure a larger box
  // to get the scale on each axis, then shrink it before scrolling.
  const size = 100;
  probe.style.cssText = `
    all: initial !important;
    display: block !important;
    position: absolute !important;
    left: 0 !important;
    top: 0 !important;
    width: ${size}px !important;
    height: ${size}px !important;
    direction: ltr !important;
    visibility: hidden !important;
  `;
  root.append(probe);
  const box = probe.getBoundingClientRect();
  if (box.width && box.height) {
    probe.style.setProperty("width", "1px", "important");
    probe.style.setProperty("height", "1px", "important");
    probe.style.setProperty("left", ((x - box.left) * size) / box.width + "px", "important");
    probe.style.setProperty("top", ((y - box.top) * size) / box.height + "px", "important");
    probe.scrollIntoView({ block: "start", inline: "start", behavior: "instant" });
  }
  probe.remove();
  if (style === null) root.removeAttribute("style");
  else root.setAttribute("style", style);
})(__point__);

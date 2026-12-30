// Chromium Android WebView (149+) shrinks visualViewport.height when a nested WebView extends
// below the window bottom, shifting scroll into visualViewport.offsetTop and snapping back as
// the parent scrolls it into view. Drain unzoomed offsetTop into window.scrollY so it stays ~0.
const viewport = window.visualViewport;
if (viewport && !window.__t3AndroidVisualViewportScrollFix) {
  window.__t3AndroidVisualViewportScrollFix = true;
  let prevHeight = viewport.height;
  let prevOffsetTop = viewport.offsetTop;
  let prevScale = viewport.scale;
  let busy = false;
  let probe = null;

  const isUnzoomed = (scale) => Math.abs(scale - 1) < 0.01;

  const drain = () => {
    if (busy || !isUnzoomed(viewport.scale)) return;
    const scroller = document.scrollingElement || document.documentElement;
    if (!scroller) return;
    const maxY = Math.max(0, scroller.scrollHeight - window.innerHeight);
    const scrollY = window.scrollY;
    const offsetTop = viewport.offsetTop;
    const keep =
      scrollY + offsetTop >= maxY - 1 && viewport.height < window.innerHeight - 2 ? 1 : 0;
    if (offsetTop <= keep + 0.5) return;

    const targetY = Math.min(maxY, scrollY + offsetTop - keep);
    busy = true;
    try {
      if (!probe) {
        probe = document.createElement("t3-vv-probe");
        probe.style.cssText =
          "position:fixed;left:0;top:0;width:1px;height:1px;pointer-events:none;opacity:0;margin:0;padding:0;border:0;scroll-margin:0;";
      }
      if (!probe.parentNode && document.documentElement) {
        document.documentElement.appendChild(probe);
      }
      const scrollPaddingTop =
        Number.parseFloat(getComputedStyle(document.documentElement).scrollPaddingTop) || 0;
      probe.style.top = `${scrollPaddingTop + keep}px`;
      probe.style.left = `${viewport.offsetLeft}px`;
      if (targetY > scrollY) {
        window.scrollTo({ top: targetY, left: window.scrollX, behavior: "instant" });
      }
      probe.scrollIntoView({ block: "start", inline: "nearest", behavior: "instant" });
      prevHeight = viewport.height;
      prevOffsetTop = viewport.offsetTop;
      prevScale = viewport.scale;
    } finally {
      busy = false;
    }
  };

  const sync = (event) => {
    if (busy) return;
    const height = viewport.height;
    const offsetTop = viewport.offsetTop;
    const scale = viewport.scale;
    const heightDelta = height - prevHeight;
    const offsetDelta = prevOffsetTop - offsetTop;
    if (isUnzoomed(scale) && isUnzoomed(prevScale) && heightDelta > 0 && offsetDelta > 0) {
      window.scrollBy({ top: Math.min(heightDelta, offsetDelta), left: 0, behavior: "instant" });
    }
    prevHeight = height;
    prevOffsetTop = viewport.offsetTop;
    prevScale = scale;
    if (event.type === "scroll") drain();
  };

  viewport.addEventListener("resize", sync, { passive: true });
  viewport.addEventListener("scroll", sync, { passive: true });
}

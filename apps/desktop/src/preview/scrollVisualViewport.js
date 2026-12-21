// No CDP command sets the visual viewport's offset, but scrolling an element into view moves it
// before the layout viewport, so a probe at the target corner places it exactly. The probe is
// measured (a positioned root moves its containing block), LTR (so "start" is its left edge),
// and root scroll padding is lifted for the call.
(({ x, y }) => {
  const root = document.documentElement;
  const style = root.getAttribute("style");
  root.style.setProperty("scroll-padding", "0px", "important");
  const probe = document.createElement("div");
  probe.style.cssText =
    "transition:none !important;position:absolute;left:0;top:0;width:1px;height:1px;margin:0;scroll-margin:0;direction:ltr;writing-mode:horizontal-tb;visibility:hidden;pointer-events:none";
  root.append(probe);
  const origin = probe.getBoundingClientRect();
  probe.style.left = x - origin.left + "px";
  probe.style.top = y - origin.top + "px";
  probe.scrollIntoView({ block: "start", inline: "start", behavior: "instant" });
  probe.remove();
  if (style === null) root.removeAttribute("style");
  else root.setAttribute("style", style);
})(__point__);

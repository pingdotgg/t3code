import scrollbarCss from "../scrollbars.css" with { type: "text" };

/** Let the app's narrow thumb replace the browser's native thin scrollbar. */
function applyAppWidth(style) {
  if (style?.scrollbarWidth === "thin" && !style.getPropertyPriority("scrollbar-width")) {
    style.scrollbarWidth = "auto";
  }
}

function themeRules(rules) {
  for (const rule of rules) {
    applyAppWidth(rule.style);
    if (rule.cssRules) themeRules(rule.cssRules);
  }
}

function themeThinScrollbars() {
  const styles = [...document.querySelectorAll("style")];
  if (
    styles.some((element) => /scrollbar-color/i.test(element.textContent)) ||
    document.querySelector('[style*="scrollbar-color" i]')
  )
    return;
  for (const element of styles) {
    if (element.sheet && /scrollbar-width/i.test(element.textContent)) {
      themeRules(element.sheet.cssRules);
    }
  }
  for (const element of document.querySelectorAll('[style*="scrollbar-width" i]')) {
    applyAppWidth(element.style);
  }
}

const webkit = CSS.supports("selector(::-webkit-scrollbar)");
const sizing = webkit
  ? ":where(:not(iframe))::-webkit-scrollbar { height: var(--app-scrollbar-width) }"
  : ":where(body) { scrollbar-color: var(--app-scrollbar-thumb) transparent }";
const sheet = document.createElement("style");
sheet.textContent = `@layer t3-scrollbars { ${scrollbarCss} ${sizing} }`;
document.head.prepend(sheet);
if (webkit) {
  themeThinScrollbars();
  if (document.readyState === "loading") {
    window.addEventListener("DOMContentLoaded", themeThinScrollbars, { once: true });
  }
}

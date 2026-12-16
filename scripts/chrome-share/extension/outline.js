// Executed in Chrome's isolated world, in the main frame only.
globalThis.collectOutline = function collectOutline(expectedUrl) {
  if (location.href !== expectedUrl) return null;
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  const lines = [];
  let length = 0;
  for (let n = 0; n < 15000 && length < 5980; n++) {
    const node = walker.nextNode();
    if (!node) break;
    const el = node.parentElement;
    if (
      !el ||
      el.closest(
        "script,style,template,noscript,textarea,input,select,[hidden],[inert],[aria-hidden=true],[role=textbox]",
      ) ||
      el.isContentEditable
    )
      continue;
    const text = node.data.slice(0, 6000).replace(/\s+/g, " ").trim();
    if (
      !text ||
      !el.checkVisibility({
        opacityProperty: true,
        visibilityProperty: true,
        contentVisibilityAuto: true,
      })
    )
      continue;
    const role = el.closest(
      "h1,h2,h3,h4,h5,h6,a,button,label,th,li,[role=heading],[role=link],[role=button]",
    );
    const line = role ? "[" + (role.getAttribute("role") || role.localName) + "] " + text : text;
    lines.push(line);
    length += line.length + 1;
  }
  const result = lines.join("\n");
  return length >= 5980 ? result.slice(0, 5980) + "\n[… truncated]" : result;
};

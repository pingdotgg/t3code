// Runs inside a page being edited, before its own scripts. See pageEdits.ts for the other side.
(() => {
  const EDIT = "data-t4-edit";
  const SELECTED = "data-t4-selected";
  const post = (message) => parent.postMessage({ source: "t4-artifact-page", ...message }, "*");
  const dirty = new Set();
  let selected = null;

  const style = document.createElement("style");
  style.setAttribute("data-t4-bridge", "");
  style.textContent = `
    [${EDIT}]:hover, img:hover { outline: 1px dashed #3b82f6 !important; outline-offset: 2px !important; cursor: text !important; }
    [${SELECTED}] { outline: 2px solid #3b82f6 !important; outline-offset: 2px !important; }
  `;
  document.documentElement.append(style);
  document.querySelector("script[data-t4-bridge]")?.remove();

  const cleanCopy = (element) => {
    const copy = element.cloneNode(true);
    for (const node of [copy, ...copy.querySelectorAll("*")]) {
      node.removeAttribute(EDIT);
      node.removeAttribute(SELECTED);
      node.removeAttribute("contenteditable");
    }
    return copy;
  };

  const report = () => {
    if (selected === null) {
      post({ type: "select", selection: null });
      return;
    }
    const rect = selected.getBoundingClientRect();
    post({
      type: "select",
      selection: {
        tag: selected.tagName.toLowerCase(),
        text: (selected.innerText || selected.getAttribute("alt") || "").trim().slice(0, 2000),
        html: cleanCopy(selected).outerHTML.slice(0, 4000),
        editable: selected.hasAttribute(EDIT),
        rect: { top: rect.top, left: rect.left, bottom: rect.bottom },
      },
    });
  };

  const select = (element) => {
    if (element === selected) return;
    if (selected !== null) {
      selected.removeAttribute(SELECTED);
      selected.removeAttribute("contenteditable");
    }
    selected = element;
    if (selected !== null) {
      selected.setAttribute(SELECTED, "");
      if (selected.hasAttribute(EDIT)) selected.setAttribute("contenteditable", "true");
    }
    report();
  };

  const reportEdits = () => {
    const edits = [];
    for (const element of dirty) {
      // An edited element inside another is already part of the outer one's text.
      if ([...dirty].some((other) => other !== element && other.contains(element))) continue;
      edits.push({ id: Number(element.getAttribute(EDIT)), html: cleanCopy(element).innerHTML });
    }
    post({ type: "edits", edits });
  };

  // On the window and before the page's own handlers, so buttons and links do not act on a click.
  for (const type of ["click", "submit", "auxclick", "dblclick"]) {
    addEventListener(
      type,
      (event) => {
        event.preventDefault();
        event.stopImmediatePropagation();
      },
      true,
    );
  }
  addEventListener(
    "pointerdown",
    (event) => {
      const target = event.target instanceof Element ? event.target : null;
      const element = target?.closest(`[${EDIT}]`) ?? target?.closest("img, svg, video, section");
      select(element ?? null);
      event.stopImmediatePropagation();
    },
    true,
  );
  addEventListener(
    "input",
    (event) => {
      const element = event.target instanceof Element ? event.target.closest(`[${EDIT}]`) : null;
      if (element === null) return;
      dirty.add(element);
      reportEdits();
      // Asking for a change quotes the text as it reads now, and a longer line moves the button.
      report();
    },
    true,
  );
  // Pasted formatting would bring another page's styles along.
  addEventListener(
    "paste",
    (event) => {
      event.preventDefault();
      const text = event.clipboardData?.getData("text/plain") ?? "";
      document.execCommand("insertText", false, text);
    },
    true,
  );
  addEventListener(
    "keydown",
    (event) => {
      if (event.key === "Escape") select(null);
      if (event.key.toLowerCase() === "s" && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        post({ type: "save" });
      }
      // Browsers split a line with <div>; a break keeps the element the page's styles expect.
      if (event.key === "Enter" && !event.isComposing) {
        event.preventDefault();
        document.execCommand("insertLineBreak");
      }
      event.stopImmediatePropagation();
    },
    true,
  );
  addEventListener("scroll", report, { capture: true, passive: true });
  addEventListener("resize", report);
})();

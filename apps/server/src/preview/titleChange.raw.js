void new Promise((resolve) => {
  const truncate = (title) => {
    const cut = title.slice(0, __limit__).replace(/[\uD800-\uDBFF]$/u, "");
    const indicators = /\p{RI}+$/u.exec(cut)?.[0].length ?? 0;
    return indicators % 4 === 2 && /^\p{RI}/u.test(title.slice(cut.length))
      ? cut.slice(0, -2)
      : cut;
  };
  const findTitle = () => {
    const el = document.documentElement;
    if (el?.namespaceURI === "http://www.w3.org/2000/svg" && el.localName === "svg") {
      for (let child = el.firstElementChild; child; child = child.nextElementSibling) {
        if (child.namespaceURI === "http://www.w3.org/2000/svg" && child.localName === "title")
          return child;
      }
      return null;
    }
    return document.getElementsByTagNameNS("http://www.w3.org/1999/xhtml", "title")[0] ?? null;
  };
  const changed = () => truncate(document.title) !== __reported__;
  if (changed()) return resolve();
  let head;
  let body;
  let root;
  let title;
  let anyTitle;
  const observer = new MutationObserver(() => {
    if (changed()) {
      observer.disconnect();
      resolve();
    } else if (
      head !== document.head ||
      body !== document.body ||
      root !== document.documentElement ||
      title !== findTitle() ||
      anyTitle !== document.querySelector("title")
    ) {
      observe();
    }
  });
  const observe = () => {
    observer.disconnect();
    observer.observe(document, { childList: true });
    root = document.documentElement;
    head = document.head;
    body = document.body;
    title = findTitle();
    anyTitle = document.querySelector("title");
    if (root) observer.observe(root, { childList: true });
    if (head) observer.observe(head, { subtree: true, childList: true, characterData: true });
    if (title && !head?.contains(title)) {
      observer.observe(title, { subtree: true, childList: true, characterData: true });
      for (let ancestor = title.parentElement; ancestor; ancestor = ancestor.parentElement) {
        observer.observe(ancestor, { childList: true });
      }
    } else if (!title) {
      // A title appended later beside an inline <svg><title> (or into <body>) becomes the document title.
      const anchor = anyTitle?.parentElement ?? body;
      for (let ancestor = anchor; ancestor; ancestor = ancestor.parentElement) {
        observer.observe(ancestor, { childList: true });
      }
    }
  };
  observe();
}).then(() => __binding__(""));

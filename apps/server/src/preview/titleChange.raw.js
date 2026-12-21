void new Promise((resolve) => {
  const truncate = (title) => {
    const cut = title.slice(0, __limit__).replace(/[\uD800-\uDBFF]$/u, "");
    const indicators = /\p{RI}+$/u.exec(cut)?.[0].length ?? 0;
    return indicators % 4 === 2 && /^\p{RI}/u.test(title.slice(cut.length))
      ? cut.slice(0, -2)
      : cut;
  };
  const changed = () => truncate(document.title) !== __reported__;
  if (changed()) return resolve();
  let head;
  let root;
  let title;
  const observer = new MutationObserver(() => {
    if (changed()) {
      observer.disconnect();
      resolve();
    } else if (
      head !== document.head ||
      root !== document.documentElement ||
      title !== document.querySelector("title")
    ) {
      observe();
    }
  });
  const observe = () => {
    observer.disconnect();
    observer.observe(document, { childList: true });
    root = document.documentElement;
    head = document.head;
    title = document.querySelector("title");
    if (root) observer.observe(root, { childList: true });
    if (head) observer.observe(head, { subtree: true, childList: true, characterData: true });
    if (title && !head?.contains(title)) {
      observer.observe(title, { subtree: true, childList: true, characterData: true });
      for (let ancestor = title.parentElement; ancestor; ancestor = ancestor.parentElement) {
        observer.observe(ancestor, { childList: true });
      }
    }
  };
  observe();
}).then(() => __binding__(""));

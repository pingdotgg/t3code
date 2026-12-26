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
  // The title is the first HTML <title> anywhere in the document, or an SVG root's first <title>
  // child, so an element inserted far from the current one can take over. Watch the whole tree.
  const observer = new MutationObserver(() => {
    if (!changed()) return;
    observer.disconnect();
    resolve();
  });
  observer.observe(document, { subtree: true, childList: true, characterData: true });
}).then(() => __binding__(""));

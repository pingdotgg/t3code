import { OPEN_LINK_METHOD } from "./protocol.ts";

document.addEventListener(
  "click",
  (event) => {
    if (!event.isTrusted) return;
    const link = event.composedPath().find((node) => node.matches?.("a[href]"));
    if (!link) return;
    let url;
    try {
      url = new URL(link.getAttribute("href"), document.baseURI);
    } catch {
      return;
    }
    if (url.protocol !== "t3-thread:") return;
    if (window.parent === window) {
      link.setAttribute("target", "_blank");
      link.setAttribute("rel", "noopener");
      return;
    }
    event.preventDefault();
    window.parent.postMessage(
      {
        jsonrpc: "2.0",
        id: "t3-thread-link",
        method: OPEN_LINK_METHOD,
        params: { url: url.href, metaKey: event.metaKey, ctrlKey: event.ctrlKey },
      },
      "*",
    );
  },
  true,
);

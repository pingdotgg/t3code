import { FILE_PREVIEW_LINK_METHOD, FILE_PREVIEW_LINKS_PARAM } from "./protocol.ts";

const LOOPBACK_HOST = /^(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\])$/;

const host = window.parent;

// Runs after the page's own listeners, so a click the page handled stays the page's.
function reportLoopbackLink(event) {
  if (!event.isTrusted || event.defaultPrevented || event.button > 1) return;
  const link = event.composedPath().find((node) => node.matches?.("a[href]"));
  if (!link) return;
  let url;
  try {
    url = new URL(link.getAttribute("href"), document.baseURI);
  } catch {
    return;
  }
  if (!/^https?:$/.test(url.protocol)) return;
  // The page's own files share its origin, which is a loopback one over SSH or on this machine.
  // Another page of the report needs this script too.
  if (url.origin === new URL(location.href).origin) {
    if (url.href.split("#")[0] === location.href.split("#")[0]) return;
    url.searchParams.set(FILE_PREVIEW_LINKS_PARAM, "");
    link.href = url.href;
    return;
  }
  if (!LOOPBACK_HOST.test(url.hostname)) return;
  event.preventDefault();
  const target = link.target || document.querySelector("base[target]")?.target || "_self";
  host.postMessage(
    {
      jsonrpc: "2.0",
      method: FILE_PREVIEW_LINK_METHOD,
      params: {
        url: url.href,
        newTab:
          event.button === 1 ||
          event.metaKey ||
          event.ctrlKey ||
          event.shiftKey ||
          !/^_(?:self|parent|top)$/i.test(target),
      },
    },
    "*",
  );
}

if (host !== window) {
  window.addEventListener("click", reportLoopbackLink);
  window.addEventListener("auxclick", reportLoopbackLink);
}

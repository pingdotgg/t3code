import { trackFormState } from "./formState.js";
import { listenForImages } from "./openImage.js";
import { containedScrollIntoView } from "./scrollIntoView.js";
import { listenForShortcuts } from "./shortcuts.js";
import {
  CONTAIN_SCROLL_FRAGMENT_KEY,
  FORM_STATE_FRAGMENT_KEY,
  FORM_STATE_RESTORE_METHOD,
  HOST_CONTEXT_CHANGED_METHOD,
  OPEN_LINK_METHOD,
  SIZE_CHANGED_METHOD,
  THEME_FRAGMENT_KEY,
} from "./protocol.ts";

function applyTheme(sheet, theme) {
  if (!theme?.variables || typeof theme.variables !== "object") return;
  const scheme = theme.appearance === "light" ? "light" : "dark";
  let css = `:root{color-scheme:${scheme};`;
  for (const [name, value] of Object.entries(theme.variables)) {
    if (/^--[a-z0-9-]+$/.test(name))
      css += name + ":" + String(value).replace(/[;{}<>]/g, "") + ";";
  }
  sheet.textContent = css + "}";
}

function installTheme(sheet) {
  // Apply the theme before first paint and strip the fragment before page routing starts.
  const match = new RegExp(`[#&]${THEME_FRAGMENT_KEY}=([^&]*)`).exec(location.hash);
  if (match) {
    try {
      applyTheme(sheet, JSON.parse(decodeURIComponent(match[1])));
      history.replaceState(history.state, "", location.pathname + location.search);
    } catch {
      // A malformed fragment or a sandbox that blocks replaceState must not disable the bridge.
    }
  }
  window.addEventListener("message", ({ data }) => {
    if (
      data?.jsonrpc === "2.0" &&
      data.method === HOST_CONTEXT_CHANGED_METHOD &&
      data.params?.styles
    ) {
      applyTheme(sheet, { appearance: data.params.theme, variables: data.params.styles.variables });
    }
  });
}

function listenForLinks() {
  let nextId = 0;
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
      if (!/^https?:$/.test(url.protocol) || url.href.split("#")[0] === location.href.split("#")[0])
        return;
      if (window.parent === window) {
        link.setAttribute("target", "_blank");
        link.setAttribute("rel", "noopener");
        return;
      }
      event.preventDefault();
      window.parent.postMessage(
        {
          jsonrpc: "2.0",
          id: "t3-link-" + ++nextId,
          method: OPEN_LINK_METHOD,
          params: { url: url.href, metaKey: event.metaKey, ctrlKey: event.ctrlKey },
        },
        "*",
      );
    },
    true,
  );
}

function reportSize() {
  let lastWidth;
  let lastHeight;
  function measure() {
    const width = window.innerWidth;
    const root = document.documentElement;
    const boxHeight = root.getBoundingClientRect().height;
    // scrollHeight is rounded, so alone it can leave the frame a fraction short. Chromium then
    // gives trackpad swipes to the frame instead of the thread.
    const height = Math.ceil(
      root.scrollHeight > root.clientHeight ? Math.max(root.scrollHeight, boxHeight) : boxHeight,
    );
    if (width === lastWidth && height === lastHeight) return;
    lastWidth = width;
    lastHeight = height;
    window.parent.postMessage(
      { jsonrpc: "2.0", method: SIZE_CHANGED_METHOD, params: { height, width } },
      "*",
    );
  }

  const observer = window.ResizeObserver && new ResizeObserver(measure);
  observer?.observe(document.documentElement);
  document.addEventListener("DOMContentLoaded", () => {
    if (document.body) observer?.observe(document.body);
    measure();
  });
  window.addEventListener("load", measure);
  // A fixed-width document can keep both observed boxes unchanged as its frame resizes.
  window.addEventListener("resize", () => {
    if (window.innerWidth !== lastWidth) measure();
  });
}

const sheet = document.getElementById("t3-theme");
if (sheet) {
  const containScroll = new RegExp(`[#&]${CONTAIN_SCROLL_FRAGMENT_KEY}(?:&|$)`).test(location.hash);
  // Only a host that keeps what the reader types asks for it, so other frames do none of the work.
  const keepFormState = new RegExp(`[#&]${FORM_STATE_FRAGMENT_KEY}(?:&|$)`).test(location.hash);
  installTheme(sheet);
  listenForLinks();
  document.addEventListener(
    "click",
    (event) => {
      const control = event
        .composedPath()[0]
        ?.closest?.("label,a[href],button,input,select,textarea");
      if (
        event.isTrusted &&
        control?.tagName === "LABEL" &&
        control.control &&
        document.activeElement !== control.control
      ) {
        control.control.focus({ preventScroll: true });
      }
    },
    true,
  );
  if (window.parent !== window) {
    if (containScroll) Element.prototype.scrollIntoView = containedScrollIntoView;
    reportSize();
    listenForImages((message) => window.parent.postMessage(message, "*"));
    listenForShortcuts();
    if (keepFormState) {
      const restore = trackFormState((message) => window.parent.postMessage(message, "*"));
      window.addEventListener("message", ({ source, data }) => {
        if (
          source === window.parent &&
          data?.jsonrpc === "2.0" &&
          data.method === FORM_STATE_RESTORE_METHOD
        ) {
          restore(data.params?.fields);
        }
      });
    }
  }
}

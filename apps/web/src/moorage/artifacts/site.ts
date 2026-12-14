import { GUIDE } from "./exampleFiles";

const PAGE_MESSAGE = "moorage/site-page";
const ESCAPE_MESSAGE = "moorage/site-escape";

/**
 * A page in an opaque frame can't load its neighbours, so it asks the app for the next one. The app
 * answers only with a page it already has.
 */
const ASK_FOR_PAGES = `addEventListener("click",function(e){var a=e.target.closest&&e.target.closest("a[href]");if(!a)return;var h=a.getAttribute("href");if(h.charAt(0)==="#")return;e.preventDefault();parent.postMessage({type:${JSON.stringify(PAGE_MESSAGE)},page:h},"*");});addEventListener("keydown",function(e){if(e.key==="Escape"&&!e.defaultPrevented)parent.postMessage({type:${JSON.stringify(ESCAPE_MESSAGE)}},"*");});`;

// Nothing from outside loads, whatever a page asks for.
const ONLY_ITSELF =
  "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:";

const scriptSafe = (code: string) => code.replaceAll("</script", "<\\/script");

/** One page of a website with its styles, scripts and pictures written into it. */
export function wholePage(name: string): string | null {
  const html = GUIDE[name];
  if (html === undefined) return null;
  const page = new DOMParser().parseFromString(html, "text/html");
  const policy = page.createElement("meta");
  policy.httpEquiv = "Content-Security-Policy";
  policy.content = ONLY_ITSELF;
  page.head.prepend(policy);
  for (const link of page.querySelectorAll<HTMLLinkElement>('link[rel="stylesheet"]')) {
    const style = page.createElement("style");
    style.textContent = GUIDE[link.getAttribute("href") ?? ""] ?? "";
    link.replaceWith(style);
  }
  for (const script of page.querySelectorAll<HTMLScriptElement>("script[src]")) {
    const code = page.createElement("script");
    code.textContent = scriptSafe(GUIDE[script.getAttribute("src") ?? ""] ?? "");
    script.replaceWith(code);
  }
  for (const image of page.querySelectorAll("img")) {
    const picture = GUIDE[image.getAttribute("src") ?? ""];
    if (picture) image.src = `data:image/svg+xml,${encodeURIComponent(picture)}`;
  }
  const ask = page.createElement("script");
  ask.textContent = ASK_FOR_PAGES;
  page.body.append(ask);
  return `<!doctype html>${page.documentElement.outerHTML}`;
}

export type SiteMessage = { readonly page: string } | "escape";

export function readSiteMessage(data: unknown): SiteMessage | null {
  if (typeof data !== "object" || data === null || !("type" in data)) return null;
  if (data.type === ESCAPE_MESSAGE) return "escape";
  if (data.type !== PAGE_MESSAGE || !("page" in data) || typeof data.page !== "string") return null;
  return Object.hasOwn(GUIDE, data.page) && data.page.endsWith(".html")
    ? { page: data.page }
    : null;
}

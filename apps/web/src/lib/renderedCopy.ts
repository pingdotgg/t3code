import type {
  MarkdownClipboardPayload,
  RenderedMarkdownClipboardPayload,
} from "@t3tools/shared/markdownClipboard";

let lastRenderedCopy: MarkdownClipboardPayload | null = null;

/**
 * Browsers give a plain-text paste only `text/plain`, which holds the selection's Markdown source,
 * so the paste cannot recover what the selection showed from the clipboard.
 */
export function rememberRenderedCopy(payload: RenderedMarkdownClipboardPayload): void {
  lastRenderedCopy = payload.keepsSource ? null : payload;
}

/** For clipboard writes that fire no copy event; `forgetRenderedCopyOnCopy` hears the others. */
export function forgetRenderedCopy(): void {
  lastRenderedCopy = null;
}

/** Capture runs before the handler that remembers a rendered copy, so only later copies forget it. */
export function forgetRenderedCopyOnCopy(view: Window): () => void {
  view.addEventListener("copy", forgetRenderedCopy, true);
  view.addEventListener("cut", forgetRenderedCopy, true);
  return () => {
    view.removeEventListener("copy", forgetRenderedCopy, true);
    view.removeEventListener("cut", forgetRenderedCopy, true);
  };
}

/** The text a pasted selection showed, or `text` itself when it is not the last rendered copy. */
export function visiblePastedText(text: string): string {
  if (lastRenderedCopy?.text !== text) return text;
  const { body } = new DOMParser().parseFromString(lastRenderedCopy.html, "text/html");
  for (const media of body.querySelectorAll("img, picture, video, audio, iframe")) media.remove();
  // A file, thread or skill chip shows a shortened name, which does not say what it refers to.
  for (const reference of body.querySelectorAll<HTMLElement>("[data-markdown-copy]")) {
    const source = reference.getAttribute("data-markdown-copy") ?? "";
    reference.textContent = source.replace(/^`([^`]+)`$/, "$1");
    reference.style.whiteSpace = "pre-wrap";
  }
  // innerText breaks lines between blocks only for elements that are laid out.
  const host = document.createElement("div");
  host.style.cssText = "position:fixed;top:0;left:0;opacity:0;pointer-events:none";
  host.append(...body.childNodes);
  document.body.append(host);
  // A code block at the end closes with a newline that was not selected as text.
  const visible = host.innerText.replace(/\n$/, "");
  host.remove();
  return visible || text;
}

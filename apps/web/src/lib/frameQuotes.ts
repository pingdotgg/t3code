import {
  ASSISTANT_CITATION_MAX_TEXT_LENGTH,
  type AssistantCitation,
  type MessageId,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import { FRAME_REVEAL, FRAME_SELECTION } from "@t3tools/shared/htmlRender";
import { stageSnapshot } from "./citationSnapshots";
import { reportExternalSelection } from "./externalSelection";

// Document identity and all source metadata come from the timeline, never the page.
export function receiveFrameSelection(
  frame: HTMLIFrameElement,
  data: unknown,
  thread: ScopedThreadRef | undefined,
  messageId: MessageId | undefined,
  kind: "app" | "html",
  title: string,
  revision: string | undefined,
) {
  if (!data || typeof data !== "object" || !("t3" in data) || data.t3 !== FRAME_SELECTION)
    return false;
  if (!thread || !messageId || !revision || !("value" in data)) return true;
  const value = data.value;
  if (value === null) {
    reportExternalSelection({ element: frame, citation: null });
    return true;
  }
  const doc = frame.ownerDocument;
  if (
    doc.activeElement !== frame ||
    doc.defaultView?.navigator.userActivation?.isActive === false ||
    typeof value !== "object"
  )
    return true;
  const { text, start, left, top, width, height, pixels, focusY } = value as Record<
    string,
    unknown
  >;
  if (
    typeof text !== "string" ||
    text.length > ASSISTANT_CITATION_MAX_TEXT_LENGTH ||
    !text.trim() ||
    typeof start !== "number" ||
    !Number.isSafeInteger(start) ||
    start < 0 ||
    !Number.isSafeInteger(start + text.length) ||
    typeof left !== "number" ||
    typeof top !== "number" ||
    typeof width !== "number" ||
    typeof height !== "number" ||
    ![left, top, width, height].every(Number.isFinite) ||
    width <= 0 ||
    height <= 0
  )
    return true;
  const box = frame.getBoundingClientRect();
  const x = Math.max(0, left),
    y = Math.max(0, top);
  const w = Math.min(frame.clientWidth, left + width) - x,
    h = Math.min(frame.clientHeight, top + height) - y;
  if (w <= 0 || h <= 0 || !box.width || !box.height) return true;
  const sx = box.width / frame.clientWidth,
    sy = box.height / frame.clientHeight;
  const citation: AssistantCitation = {
    version: 1,
    environmentId: thread.environmentId,
    threadId: thread.threadId,
    messageId,
    source: { kind, title, revision },
    text,
    start,
    end: start + text.length,
    prefix: "",
    suffix: "",
  };
  // Encode in the host. Never trust a page-supplied URL, MIME type, or encoded image.
  if (
    typeof focusY === "number" &&
    focusY >= 0 &&
    focusY <= 1 &&
    pixels instanceof ImageData &&
    pixels.width <= 2048 &&
    pixels.height <= 4096 &&
    pixels.width * pixels.height <= 3_100_000
  ) {
    const canvas = doc.createElement("canvas");
    canvas.width = pixels.width;
    canvas.height = pixels.height;
    const ctx = canvas.getContext("2d");
    if (ctx) {
      ctx.putImageData(pixels, 0, 0);
      stageSnapshot(citation, {
        image: canvas.toDataURL("image/png"),
        focusY,
      });
    }
  }
  reportExternalSelection({
    element: frame,
    rect: new DOMRect(box.left + x * sx, box.top + y * sy, w * sx, h * sy),
    citation,
  });
  return true;
}

export function attachFrameSelection(frame: HTMLIFrameElement, accepted: () => void) {
  const clear = () => reportExternalSelection({ element: frame, citation: null });
  const popup = frame.closest("[data-citation-portal]");
  popup?.addEventListener("scroll", clear, true);
  frame.addEventListener("t3-citation-accepted", accepted);
  frame.addEventListener("load", clear);
  return () => {
    popup?.removeEventListener("scroll", clear, true);
    frame.removeEventListener("t3-citation-accepted", accepted);
    frame.removeEventListener("load", clear);
    clear();
  };
}

// A link may arrive before asset minting or iframe load. Send only offsets and a digest,
// never the citation, comment, or thread identity to a possibly navigated frame.
export async function revealFrameQuote(
  root: HTMLElement,
  citation: AssistantCitation,
): Promise<boolean> {
  const { source, start, end, text } = citation;
  if (
    !crypto.subtle ||
    !source?.revision ||
    (source.kind !== "html" && source.kind !== "app") ||
    end - start !== text.length
  )
    return false;
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)),
  ).join();
  return new Promise((resolve) => {
    let frame: HTMLIFrameElement | null = null;
    let port: MessagePort | undefined;
    const finish = (success: boolean) => {
      clearTimeout(timer);
      observer.disconnect();
      frame?.removeEventListener("load", send);
      port?.close();
      resolve(success);
    };
    const send = () => {
      if (!frame?.contentWindow || !root.isConnected) return finish(false);
      port?.close();
      const { port1, port2 } = new MessageChannel();
      port = port1;
      port1.onmessage = ({ data: top }) => {
        if (
          !frame ||
          !root.contains(frame) ||
          !root.isConnected ||
          typeof top !== "number" ||
          !Number.isFinite(top) ||
          top < 0 ||
          top > frame.clientHeight
        )
          return finish(false);
        const viewport = root.closest<HTMLElement>("[data-assistant-citation-viewport]");
        if (viewport)
          viewport.scrollBy({
            top:
              frame.getBoundingClientRect().top +
              top -
              viewport.getBoundingClientRect().top -
              viewport.clientHeight / 3,
            behavior: "instant",
          });
        finish(true);
      };
      frame.contentWindow.postMessage({ t3: FRAME_REVEAL, start, end, digest }, "*", [port2]);
    };
    const find = () => {
      frame = root.querySelector<HTMLIFrameElement>("iframe[data-quote-frame]");
      if (!frame) return;
      observer.disconnect();
      if (
        frame.dataset.quoteFrame !== source.kind ||
        frame.dataset.quoteRevision !== source.revision ||
        frame.dataset.quoteMessage !== citation.messageId
      )
        return finish(false);
      frame.addEventListener("load", send);
      send();
    };
    const observer = new MutationObserver(find);
    const timer = setTimeout(() => finish(false), 5000);
    observer.observe(root, { childList: true, subtree: true });
    find();
  });
}

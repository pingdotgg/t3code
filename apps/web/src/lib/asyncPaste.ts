import { focusedThreadPopout } from "../threadPopoutStore";

const CLIPBOARD_TIMEOUT_MS = 5_000;
const NATIVE_PASTE_TIMEOUT_MS = 1_000;

export function isPasteShortcut(event: KeyboardEvent): boolean {
  return (
    event.ctrlKey &&
    !event.altKey &&
    !event.shiftKey &&
    !event.metaKey &&
    !event.isComposing &&
    event.key.toLowerCase() === "v"
  );
}

const within = <T>(work: Promise<T>, timeoutMs: number): Promise<T> => {
  const timeout = Promise.withResolvers<never>();
  const timer = setTimeout(() => timeout.reject(new Error("Timed out")), timeoutMs);
  return Promise.race([work, timeout.promise]).finally(() => clearTimeout(timer));
};

/**
 * Reads what a native paste would deliver, without blocking the page while the app that owns the
 * clipboard answers. "files" means copied files, which only a native paste can hand over.
 */
export function readClipboardForPaste(
  // TypeScript's Clipboard type has no `unsanitized` yet.
  clipboard: { read(options: { unsanitized: string[] }): Promise<ClipboardItem[]> },
  hasFiles: () => Promise<boolean>,
): Promise<DataTransfer | "files" | "empty"> {
  const read = async () => {
    const [files, items] = await Promise.all([
      hasFiles(),
      // Sanitized HTML loses the comments and attributes that carry copied composer context.
      clipboard.read({ unsanitized: ["text/html"] }),
    ]);
    const data = new DataTransfer();
    for (const item of items) {
      for (const type of item.types) {
        if (type === "image/png") {
          data.items.add(new File([await item.getType(type)], "image.png", { type }));
        } else if (type === "text/plain" || type === "text/html") {
          data.setData(type, await (await item.getType(type)).text());
        }
      }
    }
    // Decided after the read, so the native paste asks an app that has just answered.
    if (files) return "files";
    return data.types.length > 0 ? data : "empty";
  };
  return within(read(), CLIPBOARD_TIMEOUT_MS);
}

/** Resolves true once the native paste arrived, false if the focus has left `editor`. */
export async function requestNativePaste(view: Window, editor: HTMLElement): Promise<boolean> {
  const popout = focusedThreadPopout();
  if (!view.document.hasFocus() || view.document.activeElement !== editor) return false;
  const delivered = Promise.withResolvers<boolean>();
  const onPaste = () => delivered.resolve(true);
  // On the window, because the composer stops the events it handles before they reach the editor.
  view.addEventListener("paste", onPaste, { capture: true, once: true });
  try {
    await window.desktopBridge?.pasteAsText(popout?.name);
    return await within(delivered.promise, NATIVE_PASTE_TIMEOUT_MS);
  } finally {
    view.removeEventListener("paste", onPaste, true);
  }
}

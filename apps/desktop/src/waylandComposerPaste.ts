// Chromium waits synchronously for the Wayland clipboard owner before delivering a paste
// event. The async Clipboard API lets the composer keep accepting input if the owner stalls.
async function readComposerPaste(): Promise<DataTransfer | null> {
  const items = await navigator.clipboard.read();
  const [item] = items;
  // Preserve native file lists, rich text and custom clipboard formats.
  if (items.length !== 1 || !item || item.types.length !== 1) return null;
  const [type] = item.types;
  const data = new DataTransfer();
  if (type === "image/png") {
    data.items.add(new File([await item.getType(type)], "image.png", { type }));
  } else if (type === "text/plain") {
    const text = await (await item.getType(type)).text();
    // The async API exposes copied files as file URLs instead of File objects.
    if (text.startsWith("file://")) return null;
    data.setData(type, text);
  } else {
    return null;
  }
  return data;
}

export function installWaylandComposerPaste(pasteNative: () => Promise<void>) {
  window.addEventListener("keydown", (event) => {
    const editor = event.target;
    if (
      !event.isTrusted ||
      event.defaultPrevented ||
      event.isComposing ||
      !event.ctrlKey ||
      event.altKey ||
      event.shiftKey ||
      event.metaKey ||
      event.key.toLowerCase() !== "v" ||
      !(editor instanceof HTMLElement) ||
      !editor.isContentEditable ||
      !editor.hasAttribute("data-composer-rich-text") ||
      document.activeElement !== editor ||
      !navigator.clipboard?.read
    )
      return;

    event.preventDefault();
    // Discard a late reply if the user has moved on, including a second paste.
    const pending = new AbortController();
    const signal = AbortSignal.any([pending.signal, AbortSignal.timeout(5_000)]);
    const cancel = () => pending.abort();
    window.addEventListener("blur", cancel, { signal });
    editor.addEventListener("blur", cancel, { signal });
    editor.addEventListener("keydown", cancel, { signal });
    editor.addEventListener("beforeinput", cancel, { signal });
    document.addEventListener("selectionchange", cancel, { signal });
    void readComposerPaste()
      .catch(() => null)
      .then((clipboardData) => {
        if (
          signal.aborted ||
          document.activeElement !== editor ||
          !editor.isContentEditable ||
          !document.hasFocus()
        )
          return;
        cancel();
        if (!clipboardData) {
          // The window may have closed by the time the native paste is requested.
          void pasteNative().catch(() => {});
          return;
        }
        editor.dispatchEvent(
          new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
        );
      });
  });
}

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
    // Chromium can hide text/uri-list and expose only a file URL or an absolute path.
    // Even /command could be a copied file at the root. Keep slash-prefixed text
    // on the native path despite the second clipboard read so files stay attachments.
    if (text.startsWith("file://") || text.startsWith("/")) return null;
    data.setData(type, text);
  } else {
    return null;
  }
  return data;
}

export function installWaylandComposerPaste(pasteNative: () => Promise<boolean>) {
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
    // Discard a late reply if the user has moved on, including a second paste. Typing alone keeps
    // an image: some apps encode it only when asked, and dropping it would lose the attachment.
    let caretMoved = false;
    const pending = new AbortController();
    const signal = AbortSignal.any([pending.signal, AbortSignal.timeout(5_000)]);
    const cancel = () => pending.abort();
    window.addEventListener("blur", cancel, { signal });
    editor.addEventListener("blur", cancel, { signal });
    const onKeyDown = (key: KeyboardEvent) => {
      if (key.key === "Enter" || key.ctrlKey || key.altKey || key.metaKey || key.isComposing) {
        cancel();
      }
    };
    const onCaretMove = () => {
      caretMoved = true;
    };
    editor.addEventListener("keydown", onKeyDown, { signal });
    editor.addEventListener("beforeinput", onCaretMove, { signal });
    document.addEventListener("selectionchange", onCaretMove, { signal });
    const isCurrent = () =>
      !signal.aborted &&
      document.activeElement === editor &&
      editor.isContentEditable &&
      document.hasFocus();
    void readComposerPaste()
      .catch(() => null)
      .then(async (clipboardData) => {
        const isImage = clipboardData !== null && clipboardData.files.length > 0;
        if (!isCurrent() || (caretMoved && !isImage)) {
          cancel();
          return;
        }
        if (clipboardData) {
          cancel();
          editor.dispatchEvent(
            new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
          );
          return;
        }

        // Electron targets the focused field when the IPC reaches it. Check again at
        // delivery, before either the page or Chromium can insert a stale paste.
        const guard = (paste: ClipboardEvent) => {
          if (!paste.isTrusted) return;
          // Chromium can target the paragraph containing the caret.
          if (!isCurrent() || caretMoved || !paste.composedPath().includes(editor)) {
            paste.preventDefault();
            paste.stopImmediatePropagation();
          }
          finish();
        };
        const finish = () => {
          window.removeEventListener("paste", guard, true);
          cancel();
        };
        window.addEventListener("paste", guard, true);
        try {
          // A scheduled paste can arrive after the IPC reply. If Electron skipped
          // it, release the guard now so it cannot consume the next menu paste.
          if (await pasteNative()) window.setTimeout(finish, 1_000);
          else finish();
        } catch {
          finish();
        }
      });
  });
}

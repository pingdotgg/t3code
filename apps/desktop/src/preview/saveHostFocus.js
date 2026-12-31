(async (guestId) => {
  const composition = globalThis.__dumePreviewComposition;
  if (composition) {
    const field = document.activeElement;
    let timer;
    try {
      await Promise.race([
        composition.promise,
        new Promise((_, reject) => {
          timer = setTimeout(
            () => reject(new Error("Text composition is still active. Retry the pointer action.")),
            3000,
          );
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
    if (document.activeElement !== field || globalThis.__dumePreviewComposition) {
      throw new Error("The active input changed. Retry the pointer action.");
    }
  }
  const state = (globalThis.__dumePreviewFocus ??= { saved: null, presses: [] });
  const active = document.activeElement;
  let pressed = false;
  try {
    pressed = active?.tagName === "WEBVIEW" && state.presses.includes(active.getWebContentsId());
  } catch {}
  if (!pressed) {
    const previous = state.saved;
    state.saved =
      active && active !== document.body && active.tagName !== "WEBVIEW" ? active : null;
    // The person left the field while an earlier press was still hiding its blur.
    if (state.hidden && state.saved !== previous) {
      state.hidden = false;
      previous.dispatchEvent(new FocusEvent("blur"));
      previous.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
    }
  }
  state.presses.push(guestId);
  if (state.stopHiding) return;
  // Fields save or close on blur, so hide the focus a press borrows and gives back.
  // Focus moving into a guest has no relatedTarget; a person moving to another field has one.
  const types = ["blur", "focusout", "focus", "focusin"];
  const hide = (event) => {
    if (event.target !== state.saved) return;
    if (event.type === "blur" || event.type === "focusout") {
      state.hidden = !state.restored && !event.relatedTarget;
    }
    if (state.hidden) event.stopImmediatePropagation();
    if (event.type === "focusin") state.hidden = false;
    if (state.restored && !state.hidden) state.stopHiding();
  };
  state.stopHiding = () => {
    for (const type of types) window.removeEventListener(type, hide, true);
  };
  for (const type of types) window.addEventListener(type, hide, true);
})(__guestId__);

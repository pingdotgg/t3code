((guestId) => {
  const state = globalThis.__dumePreviewFocus;
  const index = state ? state.presses.indexOf(guestId) : -1;
  if (index < 0) return;
  state.presses.splice(index, 1);
  const current = document.activeElement;
  try {
    if (
      state.saved?.isConnected &&
      current?.tagName === "WEBVIEW" &&
      current.getWebContentsId() === guestId
    )
      state.saved.focus({ preventScroll: true });
  } catch {}
  if (state.presses.length > 0) return;
  delete globalThis.__dumePreviewFocus;
  // The field's focus event can arrive after this returns; stay until it does.
  state.restored = true;
  if (state.hidden && document.activeElement === state.saved) return;
  state.stopHiding();
  if (!state.hidden) return;
  // Focus did not come back, so the field really lost it.
  state.saved.dispatchEvent(new FocusEvent("blur"));
  state.saved.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
})(__guestId__);

((guestId) => {
  const state = globalThis.__t3PreviewFocus;
  const index = state ? state.presses.indexOf(guestId) : -1;
  if (index < 0) return;
  state.presses.splice(index, 1);
  const current = document.activeElement;
  let returnedToPage = false;
  try {
    if (
      state.saved?.isConnected &&
      current?.tagName === "WEBVIEW" &&
      current.getWebContentsId() === guestId
    ) {
      // One webview's focus() leaves the keys with another until that one lets go.
      returnedToPage = state.saved.tagName === "WEBVIEW";
      if (returnedToPage) current.blur();
      state.saved.focus({ preventScroll: true });
    }
  } catch {}
  if (state.presses.length > 0) return returnedToPage;
  delete globalThis.__t3PreviewFocus;
  // The field's focus event can arrive after this returns; stay until it does.
  state.restored = true;
  if (state.hidden && document.activeElement === state.saved) return returnedToPage;
  state.stopHiding();
  if (!state.hidden) return returnedToPage;
  // Focus did not come back, so the field really lost it.
  state.saved.dispatchEvent(new FocusEvent("blur"));
  state.saved.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
  return returnedToPage;
})(__guestId__);

((guestId, hasDevTools) => {
  const state = globalThis.__t3PreviewFocus;
  const index = state ? state.presses.indexOf(guestId) : -1;
  if (index < 0) return;
  state.presses.splice(index, 1);
  const current = document.activeElement;
  // Another tab's page the person was in; the caller hands it the keyboard.
  let personPage;
  try {
    if (current?.tagName === "WEBVIEW" && current.getWebContentsId() === guestId) {
      if (state.saved?.tagName === "WEBVIEW") {
        // The clicked page keeps the keys until it lets go, also when the person's tab is gone.
        current.blur();
        if (state.saved.isConnected && state.saved.ariaHidden !== "true") {
          personPage = state.saved.getWebContentsId();
          // In this same step: the app focuses the composer once nothing holds focus.
          if (hasDevTools) state.saved.focus({ preventScroll: true });
        }
      } else if (state.saved?.isConnected) state.saved.focus({ preventScroll: true });
    }
  } catch {}
  if (state.presses.length > 0) return personPage;
  delete globalThis.__t3PreviewFocus;
  // The field's focus event can arrive after this returns; stay until it does.
  state.restored = true;
  if (state.hidden && document.activeElement === state.saved) return personPage;
  state.stopHiding();
  if (!state.hidden) return personPage;
  // Focus did not come back, so the field really lost it.
  state.saved.dispatchEvent(new FocusEvent("blur"));
  state.saved.dispatchEvent(new FocusEvent("focusout", { bubbles: true }));
})(__guestId__, __hasDevTools__);

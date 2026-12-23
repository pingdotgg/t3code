((guestId) => {
  const state = globalThis.__t3PreviewFocus;
  const index = state ? state.presses.indexOf(guestId) : -1;
  if (index < 0) return;
  state.presses.splice(index, 1);
  if (state.presses.length === 0) delete globalThis.__t3PreviewFocus;
  const current = document.activeElement;
  try {
    if (
      state.saved?.isConnected &&
      current?.tagName === "WEBVIEW" &&
      current.getWebContentsId() === guestId
    )
      state.saved.focus({ preventScroll: true });
  } catch {}
})(__guestId__);

((guestId) => {
  // Background tabs stay mounted, hidden from assistive technology.
  for (const webview of document.querySelectorAll("webview:not([aria-hidden=true])")) {
    try {
      if (webview.getWebContentsId() === guestId) webview.focus({ preventScroll: true });
    } catch {}
  }
})(__guestId__);

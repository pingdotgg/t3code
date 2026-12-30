const CONTROL_EVENTS = ["play", "pause", "volumechange", "seeked"] as const;

/**
 * Call on `fullscreenchange`. A click on a native control keeps focus on that control, where Space
 * presses it again and the arrow keys do not seek. On the video itself, Space plays and the arrows
 * seek. Chromium hides those clicks from the page, so the media events they cause stand in for them.
 */
export function focusFullscreenVideo(video: HTMLVideoElement) {
  const document = video.ownerDocument;
  if (document.fullscreenElement !== video) return;
  const focus = () => video.focus({ preventScroll: true });
  focus();
  const refocusing = new AbortController();
  const { signal } = refocusing;
  for (const type of CONTROL_EVENTS) video.addEventListener(type, focus, { signal });
  // Tab moves on to the controls, which then keep focus for the keyboard.
  video.addEventListener("keydown", (event) => event.key === "Tab" && refocusing.abort(), {
    signal,
  });
  document.addEventListener(
    "fullscreenchange",
    () => document.fullscreenElement !== video && refocusing.abort(),
    { signal },
  );
}

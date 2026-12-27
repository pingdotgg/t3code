/**
 * Entering fullscreen leaves focus on the native fullscreen button, where Space exits fullscreen
 * and the arrow keys do nothing. On the video itself, Space plays and the arrows seek.
 */
export function focusVideoInFullscreen(video: HTMLVideoElement) {
  const onFullscreenChange = () => {
    if (video.ownerDocument.fullscreenElement === video) video.focus({ preventScroll: true });
  };
  video.addEventListener("fullscreenchange", onFullscreenChange);
  return () => video.removeEventListener("fullscreenchange", onFullscreenChange);
}

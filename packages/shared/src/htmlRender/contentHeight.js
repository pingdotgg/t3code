export function contentHeight() {
  const root = document.documentElement;
  const boxHeight = root.getBoundingClientRect().height;
  // scrollHeight is rounded, so alone it can leave the frame a fraction short. Chromium then
  // gives trackpad swipes to the frame instead of the thread.
  return Math.ceil(
    root.scrollHeight > root.clientHeight ? Math.max(root.scrollHeight, boxHeight) : boxHeight,
  );
}

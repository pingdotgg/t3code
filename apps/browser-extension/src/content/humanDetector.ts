/**
 * Only agent tabs get this content script, so a trusted pointer or key event here means the
 * user took the tab by hand. Reporting it lets the server interrupt the running preview step.
 */
const THROTTLE_MS = 1_000;

export const installHumanDetector = (report: () => void): (() => void) => {
  let lastReport = 0;
  const notify = () => {
    const now = Date.now();
    if (now - lastReport < THROTTLE_MS) return;
    lastReport = now;
    report();
  };
  const onPointer = (event: Event) => {
    if (event.isTrusted) notify();
  };
  const onKey = (event: Event) => {
    if (event.isTrusted) notify();
  };
  window.addEventListener("pointerdown", onPointer, true);
  window.addEventListener("keydown", onKey, true);
  return () => {
    window.removeEventListener("pointerdown", onPointer, true);
    window.removeEventListener("keydown", onKey, true);
  };
};

export function subscribeTvWakeups(target: EventTarget, pathname: () => string, wake: () => void) {
  const onWake = () => {
    const path = pathname();
    if (path === "/tv" || path.startsWith("/tv/")) wake();
  };
  target.addEventListener("y3-tv-resume", onWake);
  target.addEventListener("online", onWake);
  return () => {
    target.removeEventListener("y3-tv-resume", onWake);
    target.removeEventListener("online", onWake);
  };
}

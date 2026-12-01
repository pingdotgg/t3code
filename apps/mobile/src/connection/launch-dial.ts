// How long the UI modules wait for the launch's first socket to open. Each step of a connect is
// an answer from native, and each one waits behind the UI modules and the first render, which
// hold the JS thread for several hundred milliseconds. A LAN socket opens in a few tens of
// milliseconds; a slow route runs into this limit and connects as it did before.
const SOCKET_WAIT_MS = 200;

let settle: (() => void) | null = null;

/** The launch's first socket opened or failed, or the launch has none to open. */
export function launchSocketSettled(): void {
  settle?.();
}

/**
 * Runs `run` in its own task once the launch's first socket settled, or after a short wait. A
 * timer calls it: a promise would swallow an error it throws, which must stay fatal like one
 * thrown while the bundle loads.
 */
export function afterLaunchSocket(run: () => void): void {
  let waiting = true;
  const start = () => {
    if (!waiting) return;
    waiting = false;
    settle = null;
    clearTimeout(limit);
    // A later task: the requests the open socket releases go out first.
    setTimeout(run, 0);
  };
  const limit = setTimeout(start, SOCKET_WAIT_MS);
  settle = start;
}

// macOS registers any AppKit-loading child of T3 Code under T3 Code's own bundle, so the
// update installer has to tell T3 Code's long-lived helpers apart from stray processes.
const helperProcessIds = new Set<number>();

interface HelperProcess {
  readonly pid?: number | undefined;
  once(event: "exit", listener: () => void): unknown;
}

export function trackHelperProcess(child: HelperProcess): void {
  const pid = child.pid;
  if (pid === undefined) return;
  helperProcessIds.add(pid);
  child.once("exit", () => {
    helperProcessIds.delete(pid);
  });
}

export function liveHelperProcessIds(): ReadonlyArray<number> {
  return [...helperProcessIds];
}

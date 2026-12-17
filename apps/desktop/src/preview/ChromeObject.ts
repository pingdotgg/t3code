/**
 * Chrome gives every page `chrome.loadTimes`, `chrome.csi` and `chrome.app`; Electron leaves the
 * object empty. Google reads that beside the Chrome User-Agent and refuses the sign-in ("This
 * browser or app may not be secure"), so the page gets the members Chrome would have defined.
 *
 * Electron compiles this function's source text in the page, so it can use nothing outside itself.
 */
export function installChromeObject() {
  const page = window as unknown as { chrome?: Record<string, unknown> };
  const chrome = (page.chrome ??= {});
  const navigation = () =>
    performance.getEntriesByType("navigation")[0] as PerformanceNavigationTiming | undefined;
  /** Chrome reports a milestone the page has not reached as 0. */
  const epochMs = (offset: number | undefined) => (offset ? performance.timeOrigin + offset : 0);
  const installStates = {
    DISABLED: "disabled",
    INSTALLED: "installed",
    NOT_INSTALLED: "not_installed",
  };
  const runningStates = {
    CANNOT_RUN: "cannot_run",
    READY_TO_RUN: "ready_to_run",
    RUNNING: "running",
  };

  chrome["loadTimes"] ??= function loadTimes() {
    const entry = navigation();
    const protocol = entry?.nextHopProtocol || "unknown";
    const multiplexed = protocol === "h2" || protocol === "h3";
    const firstPaint = performance.getEntriesByName("first-paint")[0]?.startTime;
    return {
      requestTime: performance.timeOrigin / 1000,
      startLoadTime: performance.timeOrigin / 1000,
      commitLoadTime: epochMs(entry?.responseStart) / 1000,
      finishDocumentLoadTime: epochMs(entry?.domContentLoadedEventEnd) / 1000,
      finishLoadTime: epochMs(entry?.loadEventEnd) / 1000,
      firstPaintTime: epochMs(firstPaint) / 1000,
      firstPaintAfterLoadTime: 0,
      navigationType:
        entry?.type === "reload"
          ? "Reload"
          : entry?.type === "back_forward"
            ? "BackForward"
            : "Other",
      wasFetchedViaSpdy: multiplexed,
      wasNpnNegotiated: multiplexed,
      npnNegotiatedProtocol: protocol,
      wasAlternateProtocolAvailable: false,
      connectionInfo: protocol,
    };
  };
  chrome["csi"] ??= function csi() {
    const entry = navigation();
    return {
      startE: Math.floor(performance.timeOrigin),
      onloadT: Math.floor(epochMs(entry?.loadEventEnd)),
      pageT: performance.now(),
      tran: entry?.type === "reload" ? 16 : entry?.type === "back_forward" ? 6 : 15,
    };
  };
  chrome["app"] ??= {
    isInstalled: false,
    InstallState: installStates,
    RunningState: runningStates,
    getDetails: function getDetails() {
      return null;
    },
    getIsInstalled: function getIsInstalled() {
      return false;
    },
    installState: function installState(callback?: (state: string) => void) {
      callback?.(installStates.NOT_INSTALLED);
    },
    runningState: function runningState() {
      return runningStates.CANNOT_RUN;
    },
  };
}

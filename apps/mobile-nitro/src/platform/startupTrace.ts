export interface StartupTraceSink {
  markStartupPhase(phase: string): void;
  markLiveThreadShellSubmitted(): void;
}

let sink: StartupTraceSink | undefined;
let liveShellSubmitted = false;
let liveShellDrawn = false;
let firstThreadRowsSubmitted = false;
let firstThreadRowsLoaded = false;
const submittedEnvironments = new Set<string>();
const liveShellListeners = new Set<() => void>();
const firstRowsLoadedListeners = new Set<() => void>();

export function setStartupTraceSink(next: StartupTraceSink): void {
  sink = next;
}

/** Runs `listener` once the first cached Chats rows frame has been drawn (`home-rows-loaded`). */
export function onFirstThreadRowsLoaded(listener: () => void): () => void {
  if (firstThreadRowsLoaded) {
    listener();
    return () => {};
  }
  firstRowsLoadedListeners.add(listener);
  return () => {
    firstRowsLoadedListeners.delete(listener);
  };
}

let launchSettled: Promise<void> | undefined;

/**
 * apps/mobile's whenLaunchSettled: resolves once the first Chats rows have drawn, or after 3 s on
 * a launch that lists none. Work that can wait goes behind it to stay out of cold launch.
 */
export function whenLaunchSettled(): Promise<void> {
  return (launchSettled ??= new Promise<void>((resolve) => {
    const timer = setTimeout(resolve, 3000);
    onFirstThreadRowsLoaded(() => {
      clearTimeout(timer);
      resolve();
    });
  }));
}

/** Runs `listener` once the frame holding the first live thread list has been drawn. */
export function onLiveThreadShellDrawn(listener: () => void): () => void {
  if (liveShellDrawn) {
    listener();
    return () => {};
  }
  liveShellListeners.add(listener);
  return () => {
    liveShellListeners.delete(listener);
  };
}

export function markEnvironmentShellSubmitted(environmentId: string, registration: string): void {
  if (liveShellSubmitted || submittedEnvironments.has(environmentId)) return;
  submittedEnvironments.add(environmentId);
  markStartupPhase(`Environment shell submitted (${registration})`);
}

export function markStartupPhase(phase: string): void {
  if (!liveShellSubmitted) sink?.markStartupPhase(phase);
}

export function markFirstThreadRowsSubmitted(): void {
  if (firstThreadRowsSubmitted) return;
  firstThreadRowsSubmitted = true;
  markStartupPhase("First Chats thread rows submitted");
  markPerf("home-rows-committed");
  // The native list applies the rows it was given before the next frame.
  requestAnimationFrame(() => {
    markPerf("home-rows-loaded");
    firstThreadRowsLoaded = true;
    for (const listener of firstRowsLoadedListeners) listener();
    firstRowsLoadedListeners.clear();
  });
}

/**
 * A milestone under the name `apps/mobile`'s probe gives it, so both apps report the same
 * points. Unlike a startup phase it is still recorded after the first live shell, which a
 * return to the foreground needs.
 */
export function markPerf(name: string): void {
  sink?.markStartupPhase(name);
}

export function markLiveThreadShellSubmitted(): void {
  if (liveShellSubmitted) return;
  liveShellSubmitted = true;
  submittedEnvironments.clear();
  sink?.markLiveThreadShellSubmitted();
  // JavaScript shares the main thread with UIKit: work started now would delay the frame that
  // draws these rows. The next animation frame comes after that frame is committed.
  requestAnimationFrame(() => {
    liveShellDrawn = true;
    for (const listener of liveShellListeners) listener();
    liveShellListeners.clear();
  });
}

export function startupTraceIsActive(): boolean {
  return !liveShellSubmitted;
}

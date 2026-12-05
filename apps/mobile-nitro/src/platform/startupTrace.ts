export interface StartupTraceSink {
  markStartupPhase(phase: string): void;
  markLiveThreadShellSubmitted(): void;
}

let sink: StartupTraceSink | undefined;
let liveShellSubmitted = false;
let firstThreadRowsSubmitted = false;
const submittedEnvironments = new Set<string>();
const liveShellListeners = new Set<() => void>();

export function setStartupTraceSink(next: StartupTraceSink): void {
  sink = next;
}

export function onLiveThreadShellSubmitted(listener: () => void): () => void {
  if (liveShellSubmitted) {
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
}

export function markLiveThreadShellSubmitted(): void {
  if (liveShellSubmitted) return;
  liveShellSubmitted = true;
  submittedEnvironments.clear();
  sink?.markLiveThreadShellSubmitted();
  for (const listener of liveShellListeners) listener();
  liveShellListeners.clear();
}

export function startupTraceIsActive(): boolean {
  return !liveShellSubmitted;
}
